# Area C, step 2 evidence: a bid.accepted notification survives an outage of the CONSUMER (monolith)
# and an outage of the BROKER (RabbitMQ), and arrives exactly once.
#
# Run from the repo root, with the stack up (docker compose up -d):
#   powershell -ExecutionPolicy Bypass -File scripts\area-c-outbox-recovery.ps1
#
# Each scenario: a rider opens a bidding trip, kiat bids 150 THB (wins), preecha bids 160 THB (loses).
# The rider accepts kiat's bid. Trips writes bid.accepted to its outbox in the same transaction;
# the relay publishes it to RabbitMQ; the monolith consumes it and notifies preecha.
#
#   A. Monolith paused while the bid is accepted -> the message waits in the queue
#      -> monolith unpaused -> preecha is notified, once.
#   B. RabbitMQ stopped while the bid is accepted -> the accept still succeeds, the event waits in
#      Trips' outbox (published = f, attempts rising) -> RabbitMQ started -> published, notified, once.
#
# Before Area C, bid.accepted went to the monolith over plain HTTP, best effort: in both scenarios
# the notification was simply lost.

$ErrorActionPreference = "Stop"
$Base = if ($env:BASE_URL) { $env:BASE_URL } else { "http://localhost:8080" }
$SeedPassword = "RideHail-2026!"
$WaitSeconds = 60

function Step($msg) { Write-Host ""; Write-Host "== $msg" -ForegroundColor Cyan }

# Calls the API through the gateway. Never throws: returns Ok / Status / Body / Error.
function Api($Method, $Path, $Token, $Body) {
  $headers = @{}
  if ($Token) { $headers["Authorization"] = "Bearer $Token" }
  $params = @{ Method = $Method; Uri = "$Base$Path"; Headers = $headers; ContentType = "application/json" }
  if ($Body) { $params["Body"] = ($Body | ConvertTo-Json -Compress) }
  try {
    $data = Invoke-RestMethod @params
    return @{ Ok = $true; Status = 200; Body = $data }
  } catch {
    $resp = $_.Exception.Response
    $code = if ($resp) { [int]$resp.StatusCode } else { 0 }
    return @{ Ok = $false; Status = $code; Body = $null; Error = $_.Exception.Message }
  }
}

function Need($result, $what) {
  if (-not $result.Ok) { throw "$what failed: HTTP $($result.Status) $($result.Error)" }
  return $result.Body
}

function Login($path, $email) {
  return (Need (Api POST $path $null @{ email = $email; password = $SeedPassword }) "login $email").token
}

# How many notifications this driver has about this trip (-1 if the monolith did not answer).
function NotesFor($token, $tripId) {
  $r = Api GET "/notifications?size=100" $token
  if (-not $r.Ok) { return -1 }
  return @($r.Body | Where-Object { $_.trip_id -eq $tripId }).Count
}

function ShowOutbox($tripId) {
  docker compose exec -T trips-db psql -U trips -d trips -c "SELECT id, type, trip_id, published_at IS NOT NULL AS published, attempts, last_error FROM outbox WHERE trip_id = $tripId;"
}

function OutboxPublished($tripId) {
  $out = docker compose exec -T trips-db psql -U trips -d trips -tA -c "SELECT published_at IS NOT NULL FROM outbox WHERE trip_id = $tripId AND type = 'bid.accepted';"
  return ("$out".Trim() -eq "t")
}

function ShowQueue() {
  docker compose exec -T rabbitmq rabbitmqctl -q list_queues name messages_ready messages_unacknowledged
}

# A fresh rider, a bidding trip, a winning bid from kiat and a losing bid from preecha.
function NewBiddingTrip($kiat, $preecha) {
  $email = "outbox-demo-$([guid]::NewGuid())@example.com"
  Need (Api POST "/riders" $null @{ email = $email; password = "OutboxDemo123"; name = "Outbox Demo" }) "register rider" | Out-Null
  $riderToken = (Need (Api POST "/riders/login" $null @{ email = $email; password = "OutboxDemo123" }) "rider login").token
  $trip = Need (Api POST "/trips" $riderToken @{
    pickup_addr = "Terminal 21, Sukhumvit"; dropoff_addr = "Silom Complex"
    pickup_lat = 13.7367; pickup_lng = 100.5626; dropoff_lat = 13.7278; dropoff_lng = 100.5341
    ride_type = "bidding"; max_fare_cents = 20000
  }) "request bidding trip"
  $win = Need (Api POST "/trips/$($trip.id)/bids" $kiat @{ amount_cents = 15000 }) "kiat bids"
  Need (Api POST "/trips/$($trip.id)/bids" $preecha @{ amount_cents = 16000 }) "preecha bids" | Out-Null
  return @{ TripId = $trip.id; WinBidId = $win.id; RiderToken = $riderToken }
}

function AcceptBid($t) {
  return Api POST "/trips/$($t.TripId)/bids/$($t.WinBidId)/accept" $t.RiderToken
}

# Wait until preecha has one more notification about the trip than before; then wait a little
# longer and count again, to show a redelivery did not produce a second one.
function WaitForExactlyOne($preecha, $tripId, $before) {
  $started = Get-Date
  do {
    Start-Sleep -Seconds 2
    $n = NotesFor $preecha $tripId
    $secs = [int]((Get-Date) - $started).TotalSeconds
    Write-Host ("  +{0,2}s  notifications for preecha about trip {1}: {2}" -f $secs, $tripId, $n)
  } while ($n -le $before -and ((Get-Date) - $started).TotalSeconds -lt $WaitSeconds)
  Start-Sleep -Seconds 5
  $final = NotesFor $preecha $tripId
  Write-Host "  5 s later, still: $final"
  return ($final - $before)
}

# ---------------------------------------------------------------------------------------------

Step "Setup: the seeded drivers"
$kiat = Login "/drivers/login" "kiat@example.com"
$preecha = Login "/drivers/login" "preecha@example.com"
Write-Host "kiat (will win) and preecha (will lose) logged in"

# ===== Scenario A: the consumer (monolith) is down ==========================================

Step "A. Bidding trip with two bids"
$a = NewBiddingTrip $kiat $preecha
$beforeA = NotesFor $preecha $a.TripId
Write-Host "trip $($a.TripId); preecha's notifications about it so far: $beforeA"

Step "A. Freeze the monolith, then the rider accepts kiat's bid"
docker compose pause monolith | Out-Null
try {
  $acc = AcceptBid $a
  Write-Host "accept bid -> HTTP $($acc.Status)  (Trips does not need the monolith to accept a bid)"
  if (-not $acc.Ok) { throw "accept bid failed: $($acc.Error)  (check the accept endpoint path in this script)" }
  Start-Sleep -Seconds 3
  Write-Host "Trips' outbox: the event is already published to RabbitMQ"
  ShowOutbox $a.TripId
  Write-Host "RabbitMQ queue: the message is held for the frozen consumer (ready or unacknowledged)"
  ShowQueue
} finally {
  Step "A. Unfreeze the monolith. Nobody retries by hand."
  docker compose unpause monolith | Out-Null
}
$deltaA = WaitForExactlyOne $preecha $a.TripId $beforeA
ShowQueue

# ===== Scenario B: the broker (RabbitMQ) is down ============================================

Step "B. Bidding trip with two bids"
$b = NewBiddingTrip $kiat $preecha
$beforeB = NotesFor $preecha $b.TripId
Write-Host "trip $($b.TripId); preecha's notifications about it so far: $beforeB"

Step "B. Stop RabbitMQ, then the rider accepts kiat's bid"
docker compose stop rabbitmq | Out-Null
try {
  $acc = AcceptBid $b
  Write-Host "accept bid -> HTTP $($acc.Status)  (the rider is not blocked by the broker being down)"
  if (-not $acc.Ok) { throw "accept bid failed: $($acc.Error)" }
  Start-Sleep -Seconds 4
  Write-Host "Trips' outbox: the event waits, unpublished, and the relay keeps trying"
  ShowOutbox $b.TripId
} finally {
  Step "B. Start RabbitMQ again. Nobody retries by hand."
  docker compose start rabbitmq | Out-Null
}
$started = Get-Date
do {
  Start-Sleep -Seconds 2
  $pub = OutboxPublished $b.TripId
  Write-Host ("  +{0,2}s  outbox row published: {1}" -f [int]((Get-Date) - $started).TotalSeconds, $pub)
} while (-not $pub -and ((Get-Date) - $started).TotalSeconds -lt $WaitSeconds)
ShowOutbox $b.TripId
$deltaB = WaitForExactlyOne $preecha $b.TripId $beforeB

# ===== Result ================================================================================

Step "Result"
Write-Host "A (monolith down): preecha notified $deltaA time(s) about trip $($a.TripId)"
Write-Host "B (RabbitMQ down): preecha notified $deltaB time(s) about trip $($b.TripId)"
if ($deltaA -eq 1 -and $deltaB -eq 1) {
  Write-Host ""
  Write-Host "PASS: both outages delayed the notification; neither lost it nor sent it twice." -ForegroundColor Green
} else {
  Write-Host ""
  Write-Host "FAIL: expected exactly 1 notification in each scenario." -ForegroundColor Red
  exit 1
}
