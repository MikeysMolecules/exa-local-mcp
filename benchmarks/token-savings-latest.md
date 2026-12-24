# Token savings benchmark

* Mode: `offline_html_vs_structured_extract`
* Generated: 2026-12-24T04:38:50.029Z
* Focused content: Offline structured extract: page title plus each heading with the first paragraph or code block under it, capped at 2500 characters
* Token estimates: `chars/4` = Math.ceil(chars / 4), a rough character based estimate; `words` = Math.ceil(words * 1.3), a rough word based estimate. Estimates only. Real token counts depend on the tokenizer of the model in use. Use OLLAMA_HOST mode for a local model's own prompt_eval_count.
* Local Ollama model mode: off (OLLAMA_HOST not set)

| URL | HTTP | Raw HTML chars | Raw HTML tokens (chars/4) | Visible text chars | Visible text tokens (chars/4) | Focused chars | Focused tokens (chars/4) | Focused vs raw HTML | Focused vs visible text |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| https://nodejs.org/api/fs.html | 200 | 1129918 | 282480 | 273393 | 68349 | 2500 | 625 | 99.8% | 99.1% |
| https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Array/map | 200 | 179237 | 44810 | 12328 | 3082 | 2503 | 626 | 98.6% | 79.7% |
| https://www.typescriptlang.org/docs/handbook/2/everyday-types.html | 200 | 325046 | 81262 | 30896 | 7724 | 2497 | 625 | 99.2% | 91.9% |
| https://docs.python.org/3/library/json.html | 200 | 116145 | 29037 | 27407 | 6852 | 2285 | 572 | 98% | 91.7% |
| https://www.sqlite.org/lang_select.html | 200 | 2035674 | 508919 | 37973 | 9494 | 2503 | 626 | 99.9% | 93.4% |
| **Total (5 pages)** | | **3786020** | **946508** | **381997** | **95501** | **12288** | **3074** | **99.7%** | **96.8%** |

Word based estimates (words * 1.3), totals: raw HTML 306589, visible text 79480, focused 2594.
