# Implementation notes: reservation-service v2 (dev team)

## Changes
- The reservation-service now uses an optimistic lock (version column) on the stock_level row. A conflicting update must retry at most 3 times and then fail with HTTP 409.
- Warehouse selection moved from the monolith into reservation-service; the distance lookup uses the postcode centroid table.
- Expired reservations are released by a job that runs every 5 minutes, so a reservation may live up to 35 minutes.
- Refund requests are processed asynchronously through the payments queue; the refund endpoint returns 202 and the status changes to Refunded when the payment provider confirms.
- The legacy /api/v1/stock endpoint is deprecated but must keep working for the Bristol handheld scanners until Q2.

## Known limitations
- Postcode lookup falls back to Leeds when the postcode is unknown.
- Partial refunds on orders paid with two cards are TBD.
