$BASE     = "https://tomato-server-project.onrender.com"
$SECRET   = "whsec_aiopen_r2_test"
$ORDER_ID = "9e1c437d-9b8d-41f7-b8e4-e00e04980d36"

$evtId = "evt_" + [guid]::NewGuid().ToString("N")
$rawBody = @{
  id   = $evtId
  type = "payment.succeeded"
  data = @{ order_id = $ORDER_ID; amount = 250 }
} | ConvertTo-Json -Compress -Depth 4

$t = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
$hmac = New-Object System.Security.Cryptography.HMACSHA256
$hmac.Key = [System.Text.Encoding]::UTF8.GetBytes($SECRET)
$v1 = -join ($hmac.ComputeHash([System.Text.Encoding]::UTF8.GetBytes("$t.$rawBody")) | ForEach-Object { $_.ToString("x2") })

Invoke-RestMethod -Method Post -Uri "$BASE/api/payments/webhook" `
  -Headers @{ "X-Signature" = "t=$t,v1=$v1" } `
  -ContentType "application/json" -Body $rawBody
