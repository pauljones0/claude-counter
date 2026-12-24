# Third‑Party Notices

This project vendors a small amount of third‑party code/data.

## `gpt-tokenizer` (MIT)

- Used for: the bundled `o200k_base` tokenizer implementation used for approximate token counting.
- Vendored file: `src/vendor/o200k_base.js`, minified by upstream and not modified here.
- Version: 2.8.1
- Upstream file: <https://unpkg.com/gpt-tokenizer@2.8.1/dist/o200k_base.js>
- Upstream source: <https://github.com/niieani/gpt-tokenizer>
- SHA-256: `5a15785de2e276c283545b7c86924f656c77d50566e0e7366532199bc4af126f`
- License: MIT (full text below).

To check the file against upstream, compare these two hashes:

```bash
sha256sum src/vendor/o200k_base.js
curl -s https://unpkg.com/gpt-tokenizer@2.8.1/dist/o200k_base.js | sha256sum
```

### MIT License (gpt-tokenizer)

```
MIT License

Copyright (c) 2023-2024 Bazyli Brzoska

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
