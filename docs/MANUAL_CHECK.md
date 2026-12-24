# Check the brief by hand

These steps check the live site against three parts of the brief: "Architecture expected", "Required contract" and "Test hooks". They take about 10 minutes. For requirements M1 to M7, G1 and G2, see [REQUIREMENTS_CHECK.md](REQUIREMENTS_CHECK.md).

Use **PowerShell 7** (`pwsh`, the VS Code terminal). Paste one block at a time, in order, in the same window. Each check says what you should see.

## 0. Set up

This makes a small helper, `Call`, that sends a request and prints the status code and the JSON reply.

```powershell
$url = 'https://tomato-live-87ag.onrender.com'

function Call($method, $path, $token, $body, $headers = @{}) {
  if ($token) { $headers['Authorization'] = "Bearer $token" }
  $request = @{ Method = $method; Uri = "$url$path"; Headers = $headers; SkipHttpErrorCheck = $true }
  if ($body) {
    $request.ContentType = 'application/json'
    $request.Body = if ($body -is [string]) { $body } else { $body | ConvertTo-Json -Depth 5 -Compress }
  }
  $reply = Invoke-WebRequest @request
  Write-Host "$method $path -> $($reply.StatusCode)" -ForegroundColor Cyan
  Write-Host $reply.Content
  $reply.Content | ConvertFrom-Json
}
```

## 1. API docs at `/docs`

Open https://tomato-live-87ag.onrender.com/docs in a browser. You should see every endpoint. This lists the ones the brief names:

```powershell
$spec = Invoke-RestMethod "$url/openapi.json"
$spec.paths.PSObject.Properties.Name | Where-Object { $_ -match 'orders|riders|payments/webhook|eval' }
```

**Expect** these nine, among others: `/api/orders`, `/api/orders/{id}`, `/api/orders/{id}/status`, `/api/orders/{id}/track`, `/api/riders/{id}/location`, `/api/riders/{id}/offers`, `/api/riders/{id}/offers/{offerId}/accept`, `/api/payments/webhook` and `/api/eval/actors`.

## 2. Test hook: `POST /api/eval/actors`

```powershell
$actors = Call POST '/api/eval/actors' $null '{"riders":2,"restaurants":1,"customers":1,"near":{"lat":15.4909,"lng":73.8278},"rider_capacity":2}'
$near, $far = $actors.riders
$restaurant = $actors.restaurants[0]
$customer = $actors.customers[0]
```

**Expect** `200`, and exactly this shape: riders with `id`, `token`, `capacity` (2), and restaurants and customers with `id`, `token`.

## 3. `POST /api/orders` with an `Idempotency-Key`

```powershell
$key = @{ 'Idempotency-Key' = [guid]::NewGuid().ToString() }
$order = Call POST '/api/orders' $customer.token @{ restaurant_id = $restaurant.id } $key.Clone()
$again = Call POST '/api/orders' $customer.token @{ restaurant_id = $restaurant.id } $key.Clone()
"Same order both times: $($order.id -eq $again.id)"
$null = Call POST '/api/orders' $customer.token @{ restaurant_id = $restaurant.id }
```

**Expect** `201` with `id`, `status` = `PLACED` and `total`. The repeat gives the same order, so the line says `True`. The last request has no key and is refused with `400`.

## 4. Only legal moves, and payment comes first

```powershell
$null = Call POST "/api/orders/$($order.id)/status" $restaurant.token @{ status = 'READY' }
```

**Expect** `409`. The order is not paid yet, so it cannot jump from `PLACED` to `READY`.

## 5. Payment webhook: `POST /api/payments/webhook`

The signature is a hash of the time, a dot and the exact body, made with the secret from the brief.

```powershell
function Sign($body, $secret = 'whsec_aiopen_r2_test') {
  $t = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
  $hmac = [System.Security.Cryptography.HMACSHA256]::new([Text.Encoding]::UTF8.GetBytes($secret))
  $hash = $hmac.ComputeHash([Text.Encoding]::UTF8.GetBytes("$t.$body"))
  @{ 'X-Signature' = "t=$t,v1=$([Convert]::ToHexString($hash).ToLower())" }
}
$event = @{ id = "evt_$([guid]::NewGuid())"; type = 'payment.succeeded'; data = @{ order_id = $order.id; amount = $order.total } } | ConvertTo-Json -Compress

# Signed with a wrong secret
$null = Call POST '/api/payments/webhook' $null $event (Sign $event 'wrong-secret')
$null = Call GET "/api/orders/$($order.id)" $customer.token

# Signed correctly, then sent a second time
$null = Call POST '/api/payments/webhook' $null $event (Sign $event)
$null = Call POST '/api/payments/webhook' $null $event (Sign $event)
$null = Call GET "/api/orders/$($order.id)" $customer.token
```

**Expect**, in order: `401` for the forged one, and the order still `PLACED`. Then `200` with `APPLIED`, `200` marked as a duplicate, and the order now `ACCEPTED`.

## 6. Live tracking: `GET /api/orders/:id/track` (SSE)

This prints a command. Copy the printed line, open a **second** terminal, paste it there and leave it running.

```powershell
"curl.exe -N -H 'Authorization: Bearer $($customer.token)' $url/api/orders/$($order.id)/track"
```

**Expect** a `snapshot` event straight away in the second terminal.

## 7. Dispatch: location, offer, accept

An offer lasts 30 seconds, so this block does all the steps together. It puts one rider about 50 m from the restaurant and the other about 1 km away.

```powershell
$pickup = (Call GET "/api/orders/$($order.id)" $customer.token).pickup
$null = Call POST "/api/riders/$($far.id)/location" $far.token @{ lat = $pickup.lat + 0.009; lng = $pickup.lng }
$null = Call POST "/api/riders/$($near.id)/location" $near.token @{ lat = $pickup.lat + 0.0005; lng = $pickup.lng }

$null = Call POST "/api/orders/$($order.id)/status" $restaurant.token @{ status = 'READY' }
Start-Sleep 3
$null = Call GET "/api/riders/$($far.id)/offers" $far.token
$offers = (Call GET "/api/riders/$($near.id)/offers" $near.token).offers
$offer = $offers[0]

$null = Call POST "/api/riders/$($far.id)/offers/$($offer.offer_id)/accept" $far.token
$null = Call POST "/api/riders/$($near.id)/offers/$($offer.offer_id)/accept" $near.token
```

**Expect**
- The reply to `READY` comes back with `rider_id` still `null`. The offer appears afterwards, because a queue worker makes it, not the HTTP request.
- The far rider gets `{"offers":[]}`. The near rider gets one offer with `offer_id` and `order_id`.
- The far rider is refused with `403`. The near rider gets `200`.

## 8. The rider moves

Watch the second terminal while this runs. It sends a ping every 5 seconds, as a rider's phone would.

```powershell
$null = Call POST "/api/orders/$($order.id)/status" $near.token @{ status = 'PICKED_UP' }
$drop = (Call GET "/api/orders/$($order.id)" $customer.token).drop
foreach ($part in 0.25, 0.5, 0.75, 1) {
  $lat = $pickup.lat + ($drop.lat - $pickup.lat) * $part
  $lng = $pickup.lng + ($drop.lng - $pickup.lng) * $part
  $null = Call POST "/api/riders/$($near.id)/location" $near.token @{ lat = $lat; lng = $lng }
  Start-Sleep 5
}
$null = Call POST "/api/orders/$($order.id)/status" $near.token @{ status = 'DELIVERED' }
```

**Expect** in the second terminal: `status` with `PICKED_UP`, then `location` events with a new position each time and a falling `eta_seconds`, then `status` with `DELIVERED`. The stream then closes by itself.

## 9. Nothing moves after delivery

```powershell
$null = Call POST "/api/orders/$($order.id)/status" $restaurant.token @{ status = 'READY' }
$null = Call GET "/api/orders/$($order.id)" $customer.token
```

**Expect** `409`, and the order still `DELIVERED`.

## 10. Architecture and repository

| The brief says | Where to look |
| --- | --- |
| Order API | `src/modules/orders` |
| Dispatch worker driven by a queue, never inside the HTTP request | `src/lib/queue.ts` and `src/modules/dispatch`. Step 7 shows it working |
| Rider location ingestion | `src/modules/riders`. Positions are kept in Redis |
| Realtime gateway | `src/modules/tracking`, using SSE. The brief allows SSE or WebSocket |
| One deployable with clear modules | One Render service, with one folder per module |
| Test hook behind an env flag | `EVAL_ENABLED` is `true` in `render.yaml` |
| Webhook secret `whsec_aiopen_r2_test` | `PAYMENT_WEBHOOK_SECRET` in `render.yaml`. Step 5 shows it working |
| Public repository | Open the [repository](https://github.com/Superman171/tomato_live) in a private browser window, signed out |
