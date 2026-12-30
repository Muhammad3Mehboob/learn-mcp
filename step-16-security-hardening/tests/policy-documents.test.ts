import { describe, it, expect } from "vitest";
import {
  parsePolicyDocument,
  splitPolicyIntoPassages,
} from "../src/policy-documents";
import { SALES_POLICIES, type PolicyVariant } from "../data/sales-policies";

describe("policy document passage splitting", () => {
  const document = [
    "# Returns Policy",
    "",
    "1. Unopened items may be returned within 30 days.",
    "2. Opened items may be returned within 14 days only if defective.",
    "",
    "3. Clearance items are final sale.",
  ].join("\n");

  it("turns each numbered rule into one passage", () => {
    const parsed = parsePolicyDocument(document);
    expect(parsed.title).toBe("Returns Policy");
    expect(parsed.passages).toHaveLength(3);
    expect(parsed.passages.map((p) => p.content)).toEqual([
      "Unopened items may be returned within 30 days.",
      "Opened items may be returned within 14 days only if defective.",
      "Clearance items are final sale.",
    ]);
  });

  it("keeps the 1-based physical source line, not the printed rule number", () => {
    const passages = splitPolicyIntoPassages(document);
    expect(passages.map((p) => p.line)).toEqual([3, 4, 6]);
    // A rule printed as "1." sits on physical line 3, so a citation points to
    // the line a person sees when they open the document.
    expect(passages[0]!.line).not.toBe(1);
  });

  it("handles CRLF line endings and blank-only documents", () => {
    const crlf = "# Title\r\n1. First.\r\n2. Second.";
    expect(parsePolicyDocument(crlf).passages).toEqual([
      { line: 2, content: "First." },
      { line: 3, content: "Second." },
    ]);
    expect(parsePolicyDocument("  \n\n").passages).toEqual([]);
  });

  it("strips bullets and leaves plain paragraphs as passages", () => {
    const parsed = parsePolicyDocument(
      ["# Note", "- Bullet rule", "* Another bullet", "Plain line"].join("\n")
    );
    expect(parsed.title).toBe("Note");
    expect(parsed.passages.map((p) => p.content)).toEqual([
      "Bullet rule",
      "Another bullet",
      "Plain line",
    ]);
  });
});

describe("sales policies for the two companies", () => {
  const variants: PolicyVariant[] = ["shared", "enterprise"];

  it("gives each company discounts, returns and credit terms", () => {
    for (const variant of variants) {
      const docs = SALES_POLICIES[variant];
      expect(docs.map((doc) => doc.documentId)).toEqual([
        "discounts",
        "returns",
        "credit_terms",
      ]);
      for (const doc of docs) {
        const parsed = parsePolicyDocument(doc.text);
        expect(parsed.title).toBe(doc.title);
        expect(parsed.passages.length).toBeGreaterThanOrEqual(2);
        for (const passage of parsed.passages) {
          expect(passage.line).toBeGreaterThan(1);
          expect(passage.content.length).toBeGreaterThan(10);
          expect(passage.content).not.toMatch(/^\d+[.)]\s/);
        }
      }
    }
  });

  it("gives one company a lower discount limit than the other", () => {
    const firstDiscountRule = (variant: PolicyVariant) =>
      parsePolicyDocument(SALES_POLICIES[variant][0]!.text).passages[0]!.content;
    const shared = firstDiscountRule("shared");
    const enterprise = firstDiscountRule("enterprise");
    expect(shared).toMatch(/up to 15% off/i);
    expect(enterprise).toMatch(/up to 10% off/i);
    const limit = (text: string) => Number(text.match(/up to (\d+)%/i)?.[1]);
    expect(limit(enterprise)).toBeLessThan(limit(shared));
  });

  it("differs between companies on returns and credit terms", () => {
    const sharedReturns = parsePolicyDocument(SALES_POLICIES.shared[1]!.text)
      .passages[0]!.content;
    const enterpriseReturns = parsePolicyDocument(
      SALES_POLICIES.enterprise[1]!.text
    ).passages[0]!.content;
    expect(sharedReturns).toMatch(/30 days/i);
    expect(enterpriseReturns).toMatch(/21 days/i);

    const sharedCredit = parsePolicyDocument(SALES_POLICIES.shared[2]!.text)
      .passages[0]!.content;
    const enterpriseCredit = parsePolicyDocument(
      SALES_POLICIES.enterprise[2]!.text
    ).passages[0]!.content;
    expect(sharedCredit).toMatch(/net 30/i);
    expect(enterpriseCredit).toMatch(/net 15/i);
  });
});
