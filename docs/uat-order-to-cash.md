# UAT script: one real job from quote to cash

Run one recent, real SHASHAT job through the ERP from start to finish, with
the people who normally do each step. The goal is to find every place where
the ERP does not match how SHASHAT works, before go-live. Write down every
difference, however small, in the "Findings" table at the end.

**Pick the job:** a recent job that is fully closed (quoted, ordered,
delivered, invoiced and paid), with one customer PO and at least one supplier
PO. Have its real documents to hand: the costing sheet, the quotation PDF,
the customer PO, the supplier PO, the delivery note and the tax invoice.

**Where:** your local ERP (`pnpm dev`, http://localhost:5173). With
`EMAIL_DRIVER=smtp`, emails are caught by Mailpit at http://localhost:8025 and
nothing reaches the customer. With `EMAIL_DRIVER=graph` (Microsoft 365), emails
really go out from sales@shashat.net, so put your own address as the customer
contact's email while you test.

**Before you start:** pull the latest `main`, then run `pnpm install`,
`pnpm db:migrate` and `pnpm --filter @shashat/shared build`.

| #   | Who                   | Step                                                                                                                                                       | Check                                                                                                     |
| --- | --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| 1   | Sales                 | Find or create the customer and the contact who received the quote (with their email).                                                                     | Name, TRN and address match the real invoice.                                                             |
| 2   | Sales                 | Create the opportunity (or the tender) for the job.                                                                                                        | Project reference matches the real one.                                                                   |
| 3   | Estimator             | Create the quotation with the same options, sections and lines as the real costing sheet.                                                                  | Totals match the real quotation to the fils. Note any line that could not be entered the way you cost it. |
| 4   | Sales → approvers     | Submit it. Approve as manager / Ops Director / CEO as the amount requires.                                                                                 | The right people were asked, in the right order.                                                          |
| 5   | Sales                 | Open the quotation, **Email to customer**. Check the To, subject and message, then Send.                                                                   | Mailpit shows the email with the PDF. The PDF looks like what you send today, on one page per option.     |
| 6   | Sales                 | **Convert to sales order** with the real customer PO number and date.                                                                                      | The order total equals the PO.                                                                            |
| 7   | Sales                 | On the order, open **Order acknowledgement**, then **Email OA to customer**.                                                                               | The OA shows the customer PO, our quote, the right sections and terms, and no hidden spare-parts lines.   |
| 8   | Project manager       | **Create project** from the order.                                                                                                                         | Project code and budget are right.                                                                        |
| 9   | Stores / warehouse    | **Reserve stock**, then **Requisition materials** for what is short.                                                                                       | The requisition lists what you really bought for this job.                                                |
| 10  | Buyer → approver      | Make the PO from the requisition for the real supplier; submit and approve; **Email to supplier**.                                                         | The PO matches the real supplier PO (price, currency, terms). Mailpit shows it.                           |
| 11  | Stores                | **Receive goods** against the PO (with lots or serials if the item has them).                                                                              | Stock on hand goes up; the PO shows received.                                                             |
| 12  | Stores                | **Stock → Issue** to the sales order with the delivery address. Click **Print the delivery note**.                                                         | The delivery note matches what was really delivered (models, quantities, serials).                        |
| 13  | Stores / sales        | On the order's **Deliveries** card, **Email** the delivery note, then **Upload signed copy** (a scan of the real signed DN) with who received it and when. | The order shows "Received by … on …"; the signed copy opens.                                              |
| 14  | Accountant            | **Draft invoice** from the order (what was delivered), post it, then **Email** it.                                                                         | Invoice number, VAT and total match the real tax invoice. Mailpit shows it.                               |
| 15  | Accountant            | Record the customer's payment against the invoice.                                                                                                         | The invoice shows Paid.                                                                                   |
| 16  | Sales                 | Mark the order **Completed**.                                                                                                                              | The timeline of the quote and the order shows every email that went out.                                  |
| 17  | Finance manager / CEO | Look at the project costs and the P&L for the project.                                                                                                     | Revenue and cost are where you expect them.                                                               |

## Findings

| #   | Step | What happened | What SHASHAT does today | Blocker for go-live? |
| --- | ---- | ------------- | ----------------------- | -------------------- |
|     |      |               |                         |                      |

The same path runs automatically on every change:
`apps/api/test/order-to-cash.e2e.ts` (through the API) and
`apps/web/e2e/order-to-cash.spec.ts` (in a browser).
