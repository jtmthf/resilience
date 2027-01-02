---
'@resiliencejs/cancellation': patch
'@resiliencejs/policies': minor
'@resiliencejs/time': patch
---

Try the API that will replace the current policies from `@resiliencejs/policies/next`. `policy`, `timeout`, `retry`, `fallback` and `custom` form one ordered list, which can run work now or wrap it as a function. A retry goes on after a try that hangs, and uses its success if that comes late. A failed retry throws the last error by default. Use `allErrors` to collect failures or `throws` to choose an error. A fallback adds its value to the type of the result.
