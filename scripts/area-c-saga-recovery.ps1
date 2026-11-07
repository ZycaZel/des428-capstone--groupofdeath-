# Area C evidence: the trip-completion saga survives the monolith being unavailable mid-completion.
#
# Run from the repo root, with the stack up (docker compose up -d):
#   powershell -ExecutionPolicy Bypass -File scripts\area-c-saga-recovery.ps1
#
# What it shows:
#   1. A trip reaches 'enroute'.
#   2. The monolith (which holds the money) is frozen with `docker compose pause`. The driver
#      completes the trip -> an error, and the saga is left recorded as 'started' with
#      attempts >= 1 and the last error. Nothing is lost: the state is in the Trips database.
#   3. The monolith is unfrozen. With NO further action by anyone, the recovery sweep finishes
#      the saga -> 'completed', the trip is 'completed', and the driver is credited exactly once.
#
# Why pause and not stop: a paused container keeps its address, so the gateway still reaches it
# afterwards. It also reproduces the nastiest case: the settle request may reach the monolith and
# be processed AFTER Trips has given up on it (timeout). The retry must then not charge twice -
# settle is idempotent by trip id, so it returns the same payment.

$ErrorActionPreference = "Stop"
$Base = if ($env:BASE_URL) { $env:BASE_URL } else { "http://localhost:8080" }
$SeedPassword = "RideHail-2026!"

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

function ShowSaga($TripId) {
  docker compose exec -T trips-db psql -U trips -d trips -c "SELECT trip_id, state, attempts, last_error, updated_at FROM completion_sagas WHERE trip_id = $TripId;"
}

function SagaState($TripId) {
  $out = docker compose exec -T trips-db psql -U trips -d trips -tA -c "SELECT state FROM completion_sagas WHERE trip_id = $TripId;"
  if ($out) { return "$out".Trim() } else { return "(none)" }
}

# ---------------------------------------------------------------------------------------------

Step "Setup: a new rider and the seeded driver"
$email = "saga-demo-$([guid]::NewGuid())@example.com"
Need (Api POST "/riders" $null @{ email = $email; password = "SagaDemo123"; name = "Saga Demo" }) "register rider" | Out-Null
$riderToken = (Need (Api POST "/riders/login" $null @{ email = $email; password = "SagaDemo123" }) "rider login").token
$driverToken = (Need (Api POST "/drivers/login" $null @{ email = "kiat@example.com"; password = $SeedPassword }) "driver login").token
Write-Host "rider $email, driver kiat@example.com"

Step "Trip: request -> accept -> start"
$trip = Need (Api POST "/trips" $riderToken @{
  pickup_addr = "Terminal 21, Sukhumvit"; dropoff_addr = "Silom Complex"
  pickup_lat = 13.7367; pickup_lng = 100.5626; dropoff_lat = 13.7278; dropoff_lng = 100.5341
  vehicle_type = "premium"
}) "request trip"
$tripId = $trip.id
Need (Api POST "/trips/$tripId/accept" $driverToken) "accept" | Out-Null
Need (Api POST "/trips/$tripId/start" $driverToken) "start" | Out-Null
$before = (Need (Api GET "/drivers/me/earnings" $driverToken) "earnings before").balance_cents
Write-Host "trip $tripId is enroute; driver balance before: $before"

Step "Failure: freeze the monolith, then the driver completes the trip"
docker compose pause monolith | Out-Null
try {
  $first = Api POST "/trips/$tripId/complete" $driverToken
  Write-Host "complete -> HTTP $($first.Status)  (expected an error: the monolith is unavailable)"
  Write-Host "saga as left by the failed request:"
  ShowSaga $tripId
} finally {
  Step "Recovery: unfreeze the monolith. Nobody retries by hand from here on."
  docker compose unpause monolith | Out-Null
}

$started = Get-Date
$deadline = $started.AddSeconds(60)
do {
  Start-Sleep -Seconds 2
  $state = SagaState $tripId
  $secs = [int]((Get-Date) - $started).TotalSeconds
  Write-Host ("  +{0,2}s  saga state: {1}" -f $secs, $state)
} while ($state -ne "completed" -and $state -ne "refunded" -and (Get-Date) -lt $deadline)
ShowSaga $tripId

Step "Check: trip completed, driver credited exactly once, a retry gets the same answer"
$tripNow = Need (Api GET "/trips/$tripId" $riderToken) "read trip"
$retry = Need (Api POST "/trips/$tripId/complete" $driverToken) "repeat complete"
$after = (Need (Api GET "/drivers/me/earnings" $driverToken) "earnings after").balance_cents
$delta = $after - $before

Write-Host "trip status:              $($tripNow.status)"
Write-Host "payment id (retry):       $($retry.payment.id)"
Write-Host "driver earning per trip:  $($retry.driver_earning_cents)"
Write-Host "driver balance change:    $delta"

if ($tripNow.status -eq "completed" -and $delta -eq $retry.driver_earning_cents) {
  Write-Host ""
  Write-Host "PASS: the saga finished on its own after the outage, and money moved exactly once." -ForegroundColor Green
} else {
  Write-Host ""
  Write-Host "FAIL: see the values above." -ForegroundColor Red
  exit 1
}
