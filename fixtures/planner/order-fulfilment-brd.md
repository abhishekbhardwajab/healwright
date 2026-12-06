# Order fulfilment and refunds: business requirements (Release 4.2)

## 1 Purpose
Acme Outdoor sells camping gear online and from two warehouses (Leeds and Bristol). This release lets customers buy items that are split across warehouses, and lets support agents issue partial refunds.

## 2 Stock reservation
- REQ-101 When an order is placed, the system shall reserve stock for every line in the warehouse closest to the delivery address.
- REQ-102 If the closest warehouse cannot fill a line, the system must reserve the remainder in the other warehouse and split the shipment.
- REQ-103 Available stock must never go below 0 units; an order that cannot be fully reserved is placed on backorder and the customer is told before paying.
- REQ-104 The order quantity per line must be between 1 and 50 units.
- REQ-105 Reservations that are not paid within 30 minutes must be released.
- REQ-106 Two customers buying the last unit at the same time: only one order may reserve it.

## 3 Payments and refunds
- REQ-201 Customers pay by card at checkout; the card is charged only once even if the customer clicks Pay twice.
- REQ-202 Support agents can issue full or partial refunds. The total refunded must not exceed the amount captured.
- REQ-203 Refunds over £250 require approval by a support manager.
- REQ-204 The agent who requests a refund cannot approve it.
- REQ-205 Every refund and approval shall be written to the audit log with the agent, time, amount and reason.
- REQ-206 The refund reason must be at least 10 characters and no more than 500 characters.

## 4 Customer communication
- REQ-301 The customer must receive one confirmation email per order, listing each shipment separately.
- REQ-302 The order tracking page should load fast.
- REQ-303 Customers can cancel an unshipped order; stock is returned to the warehouse it was reserved in.

## 5 Out of scope
Store pickup, gift cards and marketplace sellers are not part of this release.
