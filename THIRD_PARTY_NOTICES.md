# Third-party notices

iPhone AI is MIT-licensed (see LICENSE). Parts of it come from other projects, or were
written with their help. Libraries installed through pnpm and cargo carry their own licenses.

## go-ios

Parts of `packages/server/src/bridge/coredevice` (tunnel, RemoteXPC, display, touch and app services) follow
[go-ios](https://github.com/danielpaulus/go-ios). The Windows app can also include its program
`ios.exe`, unchanged.

> MIT License
>
> Copyright (c) 2019 danielpaulus
>
> Permission is hereby granted, free of charge, to any person obtaining a copy
> of this software and associated documentation files (the "Software"), to deal
> in the Software without restriction, including without limitation the rights
> to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
> copies of the Software, and to permit persons to whom the Software is
> furnished to do so, subject to the following conditions:
>
> The above copyright notice and this permission notice shall be included in all
> copies or substantial portions of the Software.
>
> THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
> IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
> FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
> AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
> LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
> OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
> SOFTWARE.

## ipb

The code of the App Switcher key in `packages/server/src/bridge/coredevice/control.ts` was learned
from the documentation of [ipb](https://github.com/ipbtools/ipb), MIT License. No code of it is included.

## JAAD

The AAC code tables in `packages/server/src/bridge/coredevice/aac-eld-tables.ts` were generated
from the tables of [JAAD](https://jaadec.sourceforge.net/), which is in the public domain.

## Node.js and Claude Code

The packaged apps include the official Node.js runtime and, unless left out, Anthropic's Claude
Code program from the Claude Agent SDK. Both are unchanged and keep their own licenses and terms.
