// Short sales policies loaded by `npm run embed` for the two companies in this
// bootcamp. Each rule is one numbered line, so `line` in a citation is that
// physical line in the document. The shared-tier company (HYPERDRIVE) has the
// higher discount limit; the enterprise-tier company
// (HYPERDRIVE_ENTERPRISE) has the lower one. The two policies also differ on
// return windows and credit terms, so the same question gets each company's
// own rule.

export interface SalesPolicyDocument {
  documentId: string;
  title: string;
  text: string;
}

export type PolicyVariant = "shared" | "enterprise";

export const SALES_POLICIES: Record<PolicyVariant, SalesPolicyDocument[]> = {
  shared: [
    {
      documentId: "discounts",
      title: "Discount Policy",
      text: [
        "# Discount Policy",
        "1. Sales representatives may offer up to 15% off the list price on standard products without approval.",
        "2. Discounts above 15% and up to 25% require written approval from a sales manager.",
        "3. Clearance items and multi-year prepaid bundles cannot be discounted further.",
      ].join("\n"),
    },
    {
      documentId: "returns",
      title: "Returns Policy",
      text: [
        "# Returns Policy",
        "1. Customers may return unopened items within 30 days of delivery for a full refund to the original payment method.",
        "2. Opened items may be returned within 14 days only if defective, and we exchange them or refund the purchase price.",
        "3. Custom-configured items and clearance items are final sale and cannot be returned.",
      ].join("\n"),
    },
    {
      documentId: "credit_terms",
      title: "Credit Terms Policy",
      text: [
        "# Credit Terms Policy",
        "1. Standard business customers receive net 30 payment terms, with payment due 30 days after the invoice date.",
        "2. Net 60 payment terms are available to customers with a clean 12-month payment history and a signed credit agreement.",
      ].join("\n"),
    },
  ],
  enterprise: [
    {
      documentId: "discounts",
      title: "Discount Policy",
      text: [
        "# Discount Policy",
        "1. Sales representatives may offer up to 10% off the list price on standard products without approval.",
        "2. Discounts above 10% and up to 20% require written approval from a regional sales manager.",
        "3. Promotional bundles and clearance items cannot be combined with any other discount.",
      ].join("\n"),
    },
    {
      documentId: "returns",
      title: "Returns Policy",
      text: [
        "# Returns Policy",
        "1. Customers may return unopened items within 21 days of delivery; a 10% restocking fee applies.",
        "2. Opened items may be returned within 10 days only if defective, and shipping charges are not refunded.",
        "3. Special-order items and clearance items are final sale and cannot be returned.",
      ].join("\n"),
    },
    {
      documentId: "credit_terms",
      title: "Credit Terms Policy",
      text: [
        "# Credit Terms Policy",
        "1. Standard business customers receive net 15 payment terms, with payment due 15 days after the invoice date.",
        "2. Net 45 payment terms require approval from the finance team and a deposit of at least 20% of the order value.",
      ].join("\n"),
    },
  ],
};
