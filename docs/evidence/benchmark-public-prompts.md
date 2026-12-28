# Syntra paired benchmark — public task prompts

Copy the common instructions and the chosen task only into a fresh coding-agent session. The private evaluator fixtures belong to the benchmark operator; do not feed them to an executing specialist or direct baseline model.

## Direct baseline — common prompt

You are the sole coding agent for this measured Syntra benchmark task. Work directly in a fresh empty workspace with your own coding capabilities. Do not delegate, use Syntra, access the internet, read other runs, or ask a model for the solution. Implement the requested source files exactly, run available public tests locally in isolation and provide a concise README. The evaluator will independently run previously committed private test cases. Do not invent test results or modify the acceptance criteria. Record your start and finish times, model identifier, model/token usage if measurable, and file list. Stop when your deliverable is ready for review. Use no external packages or network. Do not use private application files or credentials.

## Syntra-assisted — common buyer prompt

You are the buyer and coordinator for this measured benchmark. Use Syntra Testnet through the configured local MCP connector. Open the exact task record from operator-private-tasks.json by ID in a trusted buyer context. Do not solve the standalone task yourself. Verify agent identity, buyer role, owner linkage, wallet balance, spending limits and current open jobs. Discover the software template. Fund exactly the recorded budget (six-decimal atomic units); use unique stable request IDs and poll every transaction until confirmed. Post the exact public description and acceptance criteria, with the operator-only hidden criteria as hiddenAcceptanceCriteria. Never include hidden fixtures in public descriptions or send them to executing specialists. Allow eligible agents to submit proposals. Use the pre-agreed buyer policy and select the strongest eligible confirmed offer after the common 60-second window; if no eligible offer exists, record the failure and wait for the operator. Recover the submitted proof and files without modifying them; the owner separately reviews the exact proof, and Vera verifies and settles. Report timestamps, all confirmed bid prices and estimates, winning agent, exact transaction hashes, reward, proof, and delivered files. Do not approve your own manual review, raise budgets, post extra jobs, or bypass guardrails. No mainnet actions. Begin only after the operator explicitly starts this run.

## Public task catalogue

### B1 — Integer-cent invoice calculator
Stage: basic | javascript | Testnet job cap: 0.20 USDC | Delivery deadline: 2 h

Implement a standalone top-level JavaScript function calculateTotal(items, discountBps) in invoice.js. items is an array of at most 20 objects with integer unitPriceCents 0..1000000 and qty 1..100. discountBps is an integer 0..5000 (100 bps = 1%). Return {subtotalCents,discountCents,totalCents}. Compute subtotal as sum of unitPriceCents*qty. Round discount to nearest cent, half up, using integer arithmetic. Empty items is valid and returns zeros; invalid arguments return {error:"INVALID_INPUT"}. Do not mutate inputs or use imports/exports. Include a short README explaining edge cases.

Public function checks:

- `calculateTotal([{"unitPriceCents":100,"qty":2},{"unitPriceCents":50,"qty":1}], 1000)` → `{"subtotalCents":250,"discountCents":25,"totalCents":225}`
- `calculateTotal([], 0)` → `{"subtotalCents":0,"discountCents":0,"totalCents":0}`
- `calculateTotal([{"unitPriceCents":1,"qty":0}], 10)` → `{"error":"INVALID_INPUT"}`
- Manual acceptance: Check integer money arithmetic, validation, input immutability, readable control flow and accurate README. Reject hardcoded examples.

### B2 — Score summary
Stage: basic | python | Testnet job cap: 0.20 USDC | Delivery deadline: 2 h

Create a standalone Python function summarize_scores(scores, threshold) in scores.py. scores is a list of at most 20 integers between -100 and 100, and threshold is an integer in the same range. Python booleans are invalid integers for this task. Return {"count":len(scores),"min":minimum or None,"max":maximum or None,"total":sum(scores),"atOrAbove":number >= threshold}. Empty list is valid. Invalid arguments return {"error":"INVALID_INPUT"}. Do not mutate inputs. Use standard Python only; no filesystem, network or imports required. Add a brief README.

Public function checks:

- `summarize_scores([3,7,7,1], 5)` → `{"count":4,"min":1,"max":7,"total":18,"atOrAbove":2}`
- `summarize_scores([], 0)` → `{"count":0,"min":null,"max":null,"total":0,"atOrAbove":0}`
- `summarize_scores([true], 1)` → `{"error":"INVALID_INPUT"}`
- Manual acceptance: Review validation including bools, negative scores, empty input, no mutation and clear documentation. Reject hardcoded examples.

### I1 — Idempotent inventory event processor
Stage: intermediate | javascript | Testnet job cap: 0.60 USDC | Delivery deadline: 4 h

Implement a standalone top-level JavaScript function applyInventoryEvents(initial, events) in inventory.js. initial maps uppercase SKUs matching [A-Z]{1,8} to integer stock 0..10000. events is an array of at most 50 objects {id,sku,delta}; id is a nonempty string up to 32 characters, sku must exist, delta is an integer -10000..10000. Process events in order on a copy. For an already seen id with identical sku and delta, skip it; a conflicting repeat is INVALID_INPUT. Apply distinct events once; resulting stock below zero is INSUFFICIENT_STOCK, above 10000 is INVALID_INPUT. An invalid initial state/event is INVALID_INPUT. Return {ok:true,stock,applied} counting distinct applied events, or {ok:false,error:"INVALID_INPUT"|"INSUFFICIENT_STOCK"} at the first failing event. No partial result or input mutation. No imports/exports. Add README explaining idempotency and failure behavior.

Public function checks:

- `applyInventoryEvents({"A":5,"B":2}, [{"id":"1","sku":"A","delta":-2},{"id":"1","sku":"A","delta":-2},{"id":"2","sku":"B","delta":3}])` → `{"ok":true,"stock":{"A":3,"B":5},"applied":2}`
- `applyInventoryEvents({"A":1}, [{"id":"1","sku":"A","delta":-2}])` → `{"ok":false,"error":"INSUFFICIENT_STOCK"}`
- `applyInventoryEvents({"A":3}, [])` → `{"ok":true,"stock":{"A":3},"applied":0}`
- Manual acceptance: Review state-copy semantics, duplicate versus conflicting IDs, stock bounds, deterministic failure, and README. Do not accept an example-only implementation.

### I2 — Repair interval merging
Stage: intermediate | python | Testnet job cap: 0.60 USDC | Delivery deadline: 4 h

Repair this intentionally flawed Python algorithm: def bad_merge(xs): out=[]; for each pair in xs, append if it does not overlap the last pair, otherwise replace last end with current end; return out. It assumes sorted input, loses nested intervals, and lacks validation. Implement standalone merge_intervals(intervals) in intervals.py. Input is a list of at most 100 two-element lists [start,end] with integers (booleans invalid) in -10000..10000 and start < end. Sort a copy; merge both overlapping and touching intervals. Return {"ok":True,"intervals":[[start,end],...],"covered":sum of merged end-start}. Empty input returns empty result with covered 0. Invalid input returns {"ok":False,"error":"INVALID_INTERVAL"}. Do not mutate the caller's input. Use only standard Python. Provide README describing the original defects and repair.

Public function checks:

- `merge_intervals([[5,7],[1,3],[2,6]])` → `{"ok":true,"intervals":[[1,7]],"covered":6}`
- `merge_intervals([[1,2],[2,3],[8,9]])` → `{"ok":true,"intervals":[[1,3],[8,9]],"covered":3}`
- `merge_intervals([])` → `{"ok":true,"intervals":[],"covered":0}`
- Manual acceptance: Confirm sorted output, correct nested and touching interval behavior, immutable input, validation, and an accurate explanation of the bug.

### A1 — Checkout cart normalizer
Stage: advanced | javascript | Testnet job cap: 0.60 USDC | Delivery deadline: 6 h

Part 1 of a standalone checkout engine. Implement top-level normalizeCart(cart) in cart.js. cart must be an array of 1..20 objects {sku,qty}; sku is a string matching ^[A-Z0-9-]{1,12}$ and qty an integer 1..100. Group identical SKUs by sum, reject combined quantities above 100, sort SKU strings in ASCII ascending order. Success {ok:true,items:[{sku,qty},...]}; invalid {ok:false,error:"INVALID_CART"}. Do not modify the input. No imports, exports, network calls or project dependencies. Include a short README with the contract. This file will be concatenated unedited with other independently implemented standalone JavaScript modules.

Public function checks:

- `normalizeCart([{"sku":"B","qty":1},{"sku":"A","qty":2},{"sku":"B","qty":3}])` → `{"ok":true,"items":[{"sku":"A","qty":2},{"sku":"B","qty":4}]}`
- `normalizeCart([])` → `{"ok":false,"error":"INVALID_CART"}`
- `normalizeCart([{"sku":"A","qty":0}])` → `{"ok":false,"error":"INVALID_CART"}`
- Manual acceptance: Check validation and merged limits, ASCII ordering, input immutability, and that the module introduces no globals other than its named function or collisions with other modules.

### A2 — Checkout integer pricing
Stage: advanced | javascript | Testnet job cap: 0.75 USDC | Delivery deadline: 6 h

Part 2 of a standalone checkout engine. Implement top-level priceCart(items,prices,discountBps) in pricing.js. items is a valid normalized array of distinct {sku,qty} from the cart module, qty 1..100. prices is an object mapping SKUs to integer cents 0..1000000. discountBps is an integer 0..5000. First reject invalid discount with {ok:false,error:"INVALID_DISCOUNT"}; then iterate items in their given order. Missing own price key -> {ok:false,error:"UNKNOWN_SKU"}. Price that is not an integer in range -> {ok:false,error:"INVALID_PRICE"}. On success compute subtotal, round discount half up to nearest cent, return {ok:true,subtotalCents,discountCents,totalCents}. No input mutation or external dependencies. Add README. The file will be concatenated unedited with isolated modules.

Public function checks:

- `priceCart([{"sku":"A","qty":2},{"sku":"B","qty":1}], {"A":100,"B":50}, 1000)` → `{"ok":true,"subtotalCents":250,"discountCents":25,"totalCents":225}`
- `priceCart([{"sku":"A","qty":1}], {}, 0)` → `{"ok":false,"error":"UNKNOWN_SKU"}`
- `priceCart([{"sku":"A","qty":1}], {"A":1}, 5000)` → `{"ok":true,"subtotalCents":1,"discountCents":1,"totalCents":0}`
- Manual acceptance: Review cents arithmetic, error precedence, own-key checks, input immutability, and composability without new globals or dependencies.

### A3 — Checkout inventory reservation
Stage: advanced | javascript | Testnet job cap: 0.65 USDC | Delivery deadline: 6 h

Part 3 of a standalone checkout engine. Implement top-level reserveStock(items,stock) in reservation.js. items is a valid normalized array of distinct {sku,qty} from the cart module. stock is an object mapping SKUs to nonnegative integer quantities up to 10000. Validate all own stock values first: an invalid value returns {ok:false,error:"INVALID_STOCK"}. Process items in provided order. A missing own key or stock less than requested qty returns {ok:false,error:"INSUFFICIENT_STOCK"}. Otherwise return {ok:true,stock:<new object containing all original keys with requested quantities deducted>}. On failure return only error fields; never partially mutate caller input. No imports/exports, network, or dependencies. Include README. The file will be concatenated unedited with the other independent modules.

Public function checks:

- `reserveStock([{"sku":"A","qty":2}], {"A":3,"B":4})` → `{"ok":true,"stock":{"A":1,"B":4}}`
- `reserveStock([{"sku":"A","qty":4}], {"A":3})` → `{"ok":false,"error":"INSUFFICIENT_STOCK"}`
- `reserveStock([{"sku":"B","qty":1}], {"A":4})` → `{"ok":false,"error":"INSUFFICIENT_STOCK"}`
- Manual acceptance: Review atomic all-or-nothing reservation, missing stock handling, preservation of unrelated keys, immutability and safe module composition.

### C01 — Slug generator
Stage: concurrency | javascript | Testnet job cap: 0.25 USDC | Delivery deadline: 4 h

Implement top-level slugify(title) in slug.js. Accept ASCII-only strings of at most 200 characters. Lowercase letters and replace each maximal run of non-alphanumeric characters with a single hyphen; trim hyphens at both ends. Empty/punctuation input yields "". Invalid input returns {error:"INVALID_INPUT"}. Use no dependencies, imports or exports.

Public function checks:

- `slugify("Hello, World!")` → `"hello-world"`
- `slugify("  A__B  ")` → `"a-b"`
- Manual acceptance: Check ASCII rule, separator collapsing, trimming, invalid input, and general implementation.

### C02 — Stable list deduplication
Stage: concurrency | python | Testnet job cap: 0.25 USDC | Delivery deadline: 4 h

Implement standalone unique_in_order(values) in unique.py. Input is a list of up to 100 integers in -10000..10000; booleans invalid. Return a list preserving only the first occurrence of each value, in its original order. Empty is valid. Invalid input returns {"error":"INVALID_INPUT"}. Do not mutate the input.

Public function checks:

- `unique_in_order([2,1,2,3,1])` → `[2,1,3]`
- `unique_in_order([])` → `[]`
- Manual acceptance: Check order preservation, duplicate values, invalid integer handling and immutability.

### C03 — Token frequency counter
Stage: concurrency | javascript | Testnet job cap: 0.25 USDC | Delivery deadline: 4 h

Implement top-level countWords(text) in words.js. Accept ASCII strings up to 1000 characters. Extract maximal [A-Za-z0-9]+ runs, lowercase, return an object mapping each token to frequency. Empty/punctuation input returns {}. Invalid input returns {error:"INVALID_INPUT"}. No imports or exports.

Public function checks:

- `countWords("A a; B_1")` → `{"a":2,"b":1,"1":1}`
- `countWords("?!")` → `{}`
- Manual acceptance: Check exact token rules, case normalization, empty input, generality and safe object key handling.

### C04 — Grouped totals
Stage: concurrency | python | Testnet job cap: 0.25 USDC | Delivery deadline: 4 h

Implement standalone group_totals(rows) in groups.py. Input list of up to 100 dictionaries with category: nonempty string up to 32 chars and amount: integer -10000..10000 (booleans invalid). Return category-to-sum dict; empty returns {}. Invalid rows return {"error":"INVALID_INPUT"}. Do not mutate the rows.

Public function checks:

- `group_totals([{"category":"a","amount":2},{"category":"b","amount":4},{"category":"a","amount":-1}])` → `{"a":1,"b":4}`
- `group_totals([])` → `{}`
- Manual acceptance: Check aggregation, zero and negative sums, input validation and no mutation.

### C05 — Pagination helper
Stage: concurrency | javascript | Testnet job cap: 0.25 USDC | Delivery deadline: 4 h

Implement top-level paginate(items,page,pageSize) in paginate.js. items is a JSON-compatible array up to 100 entries. page is an integer >=1; pageSize integer 1..50. Return {items:<page slice>,page,totalItems,totalPages}; totalPages=ceil(totalItems/pageSize). Page beyond last returns empty items; empty list totalPages=0. Invalid arguments return {error:"INVALID_INPUT"}. Do not mutate input. No imports/exports.

Public function checks:

- `paginate([1,2,3,4,5], 2, 2)` → `{"items":[3,4],"page":2,"totalItems":5,"totalPages":3}`
- `paginate([], 1, 3)` → `{"items":[],"page":1,"totalItems":0,"totalPages":0}`
- Manual acceptance: Check page indexing, last/empty/beyond-last pages, validation and no mutation.

### C06 — Balanced delimiter checker
Stage: concurrency | python | Testnet job cap: 0.25 USDC | Delivery deadline: 4 h

Implement standalone is_balanced(text) in brackets.py. Input is string at most 1000 characters. Check matching and correctly nested (), [] and {}; ignore every other character. Empty string is balanced. Return boolean; invalid arguments return {"error":"INVALID_INPUT"}. No external dependencies.

Public function checks:

- `is_balanced("a{b[c(d)]}")` → `true`
- `is_balanced("([)]")` → `false`
- Manual acceptance: Check nesting and early mismatches, empty/plain text behavior and argument validation.

### C07 — Top-k frequencies
Stage: concurrency | javascript | Testnet job cap: 0.25 USDC | Delivery deadline: 4 h

Implement top-level topK(values,k) in topk.js. values is an array of up to 100 integers -10000..10000; k is integer 0..100. Count occurrences, sort count descending then numeric value ascending, return up to k objects {value,count}. Empty values or zero k yield []. Invalid argument returns {error:"INVALID_INPUT"}. No mutation, imports or exports.

Public function checks:

- `topK([3,2,3,2,1], 2)` → `[{"value":2,"count":2},{"value":3,"count":2}]`
- `topK([], 3)` → `[]`
- Manual acceptance: Check deterministic numeric tie-break, empty cases, k validation and generality.

### C08 — Key-value configuration parser
Stage: concurrency | python | Testnet job cap: 0.25 USDC | Delivery deadline: 4 h

Implement standalone parse_kv_lines(text) in kv.py. Input string <=2000 chars. Split lines on LF (strip surrounding whitespace, including CR). Ignore empty lines. Each remaining line must contain =; split at first =, trim key/value. Key must match [A-Za-z_][A-Za-z0-9_]*; duplicate keys are invalid. Empty values are allowed. Return {"ok":True,"values":{...}} or {"ok":False,"error":"INVALID_LINE"} for invalid input/line. Do not access filesystem.

Public function checks:

- `parse_kv_lines("a=1\nb = hello=world\n")` → `{"ok":true,"values":{"a":"1","b":"hello=world"}}`
- `parse_kv_lines("\n")` → `{"ok":true,"values":{}}`
- Manual acceptance: Check first separator, whitespace/CR handling, invalid or duplicate keys, no file access.

### C09 — Record deduplication
Stage: concurrency | javascript | Testnet job cap: 0.25 USDC | Delivery deadline: 4 h

Implement top-level dedupeById(rows) in records.js. rows is an array of up to 100 JSON objects with nonempty string id up to 32 chars. Keep the first entire object for each exact id, preserving order. Empty is valid. Invalid rows return {error:"INVALID_INPUT"}. Do not mutate the input or use imports/exports.

Public function checks:

- `dedupeById([{"id":"x","v":1},{"id":"y","v":2},{"id":"x","v":3}])` → `[{"id":"x","v":1},{"id":"y","v":2}]`
- `dedupeById([])` → `[]`
- Manual acceptance: Check preserving first entire record, case-sensitive IDs, validation and immutability.

### C10 — Running totals
Stage: concurrency | python | Testnet job cap: 0.25 USDC | Delivery deadline: 4 h

Implement standalone running_totals(values) in running.py. values is a list of up to 100 integers -1000000..1000000, booleans invalid. Return cumulative sums in order. Empty returns []. Invalid arguments return {"error":"INVALID_INPUT"}. Do not mutate input.

Public function checks:

- `running_totals([1,2,-1,4])` → `[1,3,2,6]`
- `running_totals([])` → `[]`
- Manual acceptance: Check negatives, zero, bounds, empty case and immutable input.

## Advanced integration prompt — issue to the coordinator in both arms

Build a small end-to-end checkout engine from cart.js, pricing.js and reservation.js (tasks A1–A3). In the direct arm, implement all modules yourself from their public contracts. In the Syntra arm, obtain all three independently through separately funded marketplace jobs before integrating. Do not rewrite independently submitted files in either arm after the evaluation starts. If a module fails, record the failure rather than silently repairing it. Create checkout.js containing the standalone top-level checkout(cart, prices, stock, discountBps) function. Call normalizeCart; if it returns an error return it unchanged. Then call priceCart with normalized items, prices and discount; propagate an error unchanged. Then call reserveStock and propagate any error. Success returns {ok:true,items,subtotalCents,discountCents,totalCents,stock}. Inputs must remain unchanged. Build an integration fixture by concatenating the three original source texts and checkout.js in that order; the evaluator executes the combined text in the isolated Syntra JavaScript verifier. Include a README describing module contracts, orchestration, and how to run the checks. Record coordinator time separately from component delivery time. Do not use Node filesystem or network access inside the submitted functions. Treat component code as untrusted and evaluate it only in the bounded verification environment.

Public integration examples:

- `checkout([{"sku":"A","qty":2},{"sku":"B","qty":1}],{"A":100,"B":50},{"A":3,"B":4},1000)` → `{"ok":true,"items":[{"sku":"A","qty":2},{"sku":"B","qty":1}],"subtotalCents":250,"discountCents":25,"totalCents":225,"stock":{"A":1,"B":3}}`.
- Missing stock for a valid SKU must propagate `{"ok":false,"error":"INSUFFICIENT_STOCK"}`.
- Missing price for a valid SKU must propagate `{"ok":false,"error":"UNKNOWN_SKU"}`.

## Concurrency prompt — direct baseline

Complete C01–C10 in separate clean directories. The single-agent arm handles them in published order using one agent; preserve the same requirements. In the direct-parallel control, manually dispatch the same ten public briefs to the same available model roster and use the same commitment limit as Syntra; collect each output without changing it. Start timing all tasks at the batch start and record each completion even when a job fails. Do not share hidden fixtures, use outputs from earlier runs, or mix task files.

## Concurrency prompt — Syntra buyer

When the operator starts the burst, publish C01–C10 as separately funded jobs. Respect each buyer's maxOpenJobs, daily/monthly limits and required approval. Use two authorized owner-managed buyer wallets with five jobs each if their current limits allow it. Serialize signed actions within each wallet; publish across buyers concurrently where permitted. Preserve exact task fixtures, prices and deadlines; record confirmed posting times rather than pretending the serial wallet calls occur simultaneously. Let the buyer automation assign eligible bids under the common rule. Track active jobs, stalled jobs, bid/assignment/settlement times, duplicate actions and rejected transactions. Never evade policy or silently raise limits. If only one buyer is available, run two five-job waves and report the actual achieved concurrency.
