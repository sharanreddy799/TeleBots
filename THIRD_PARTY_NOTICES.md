# Third-party software

This project's own code is MIT. It uses the following parts.

| Part | License | How it is used |
| --- | --- | --- |
| [baresip and libre](https://github.com/baresip/baresip) 4.12.0 | BSD-3-Clause | The softphone. Built from source by `scripts/build-baresip.sh` and run as a separate program. |
| Linphone patches from [sipcall-linphone](https://github.com/MohammadDallash/sipcall-linphone) | MIT | `third_party/baresip-patches`, with its license. Its call settings are reused too. |
| [eSpeak NG](https://github.com/espeak-ng/espeak-ng) | GPL-3.0-or-later | Turns text into phonemes. Installed as a system package and run as a separate program. |
| [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) | Apache-2.0 | Runs the speech models. |
| [Kitten TTS nano](https://github.com/KittenML/KittenTTS) 0.2 | Apache-2.0 | The voice. Downloaded by `scripts/get-models.sh`. |
| [Moonshine base English](https://github.com/moonshine-ai/moonshine) | MIT | Writes down spoken replies. Downloaded by `scripts/get-models.sh`. |
| [Silero VAD](https://github.com/snakers4/silero-vad) | MIT | Notices when you stop talking. Downloaded by `scripts/get-models.sh`. |
| [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk) | MIT | The MCP server. |
| [Zod](https://github.com/colinhacks/zod) | MIT | Checks requests. |

[Linphone](https://github.com/BelledonneCommunications) itself is GPL-3.0. It is not part of this
project; you install it from the app store.
