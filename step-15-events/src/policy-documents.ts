// ============================================================================
// Policy documents -> one passage per numbered rule
// ============================================================================
// A passage's `line` is the 1-based physical line number in the source
// document, not the printed rule number. That is what makes a citation
// ("discounts line 3") something a person can open and check. Markdown heading
// lines and blank lines are skipped; each remaining non-empty line is one
// rule/passage, with a leading list marker such as "1." stripped.

export interface PolicyPassage {
  line: number;
  content: string;
}

export interface ParsedPolicyDocument {
  title: string;
  passages: PolicyPassage[];
}

export function parsePolicyDocument(document: string): ParsedPolicyDocument {
  const rawLines = document.replace(/^\uFEFF/, "").split(/\r?\n/);
  const passages: PolicyPassage[] = [];
  let title = "";

  for (let index = 0; index < rawLines.length; index++) {
    const lineNumber = index + 1;
    const trimmed = rawLines[index]!.trim();
    if (!trimmed) continue;

    const heading = trimmed.match(/^#{1,6}\s*(.*?)\s*#*$/);
    if (heading) {
      if (!title) title = heading[1]!.trim();
      continue;
    }

    const rule = trimmed.match(/^(?:\d+[.)]|[-*+])\s+(.*)$/);
    const content = (rule ? rule[1]! : trimmed).trim();
    if (!content) continue;

    passages.push({ line: lineNumber, content });
  }

  return { title, passages };
}

export function splitPolicyIntoPassages(document: string): PolicyPassage[] {
  return parsePolicyDocument(document).passages;
}
