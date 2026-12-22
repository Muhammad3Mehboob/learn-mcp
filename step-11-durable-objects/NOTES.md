# Live URL
   https://learn-mcp-step-11.mehboobmuhammad125.workers.dev/mcp

## Reflection

- What I learned: Durable Objects keep one strongly consistent store per signed-in user, so a draft order built over several messages and an exact 20-write-per-minute limit can live together behind the verified tenant name.
- What was hard, and how I got past it: Proving the rate limit with truly simultaneous calls and working out why find_products found no seeded products; I added Promise.all tests where exactly 20 of 30 calls pass, and traced the empty searches to seeded products having NULL description and description_embedding, which find_products filters out.
- What I will learn next on my own: How to backfill product descriptions and run the bge-m3 embedding script for new companies so find_products works end to end, starting with the step 8 embedding docs.
