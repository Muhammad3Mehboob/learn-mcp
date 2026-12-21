# Live URL 

https://learn-mcp-step-10.mehboobmuhammad125.workers.dev/mcp

# Step 10 notes: Skills over MCP

Route: Semester edition / On my own / FDE Hackathon   (keep one)
Hours: in class ___ · at home ___ · total ___
Defence video: <link>   (this step ends milestone 3, so it needs its defence)

## What I built and how to run it

<In your words: the shared `monthly-sales-review` skill, the per-company
`company-playbook` skill, the `get_company_playbook` read tool, and the commands
you run (`npm run dev`, `npm test`, `npm run deploy`).>

## My decisions

<The choices you made, including anything Claude proposed that you changed,
refused or fixed, and why.>

## Client support: Skills over MCP in Claude and ChatGPT

<What you saw in each client, and the status you checked against the
[client support matrix](https://modelcontextprotocol.io/extensions/client-matrix).
Note that `get_company_playbook` reads the playbook even where the skill
doesn't load.>


## Reflection

- What I learned: one server can ship a shared skill for everyone plus a per-company skill built from that company's own rows, and because clients may not load skills at all, the same data also needs a plain read-only tool.
- What was hard, and how I got past it: Claude and ChatGPT ignored `company-playbook` even though `skills/list`, `skills/get` and `resources/read` returned valid, digest-matching content, so I ruled out the server by checking the digests and cross-tenant isolation, then added `get_company_playbook` and corrected the protected-resource metadata so the connector could load it.
- What I will learn next on my own: how Durable Objects hold per-user state, and how to prove from a client's own requests that it really loaded a skill instead of assuming it did.
