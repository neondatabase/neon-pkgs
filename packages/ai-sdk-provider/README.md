# @neon/ai-sdk-provider

Community [Vercel AI SDK](https://ai-sdk.dev) provider for the [Neon](https://neon.com) AI Gateway. Supports **AI SDK v6 and v7** (`ai@^6` or `ai@^7`).

The Neon AI Gateway is **branch-scoped**: each Neon project branch gets its own gateway host, and a platform token authorizes requests for that branch. Use the same `neon(modelId)` API across the branch's text models; the provider selects Anthropic Messages, OpenAI Responses, or Chat Completions for each model. Embedding models use `neon.embeddingModel(modelId)`.

`neon()` suggests canonical model ids from [neon.com/models](https://neon.com/models), such as `gpt-5-4-mini`, `llama-4-maverick`, and `gemini-3-flash`. `NeonKnownModelId` also includes retired ids so you can use them as keys when migrating stored model preferences.

## Install

```bash
npm install @neon/ai-sdk-provider ai
```

> **Requirements:** Node.js >= 20.19 with AI SDK 6. AI SDK 7 itself requires Node.js >= 22.

## Configuration

The gateway URL is branch-scoped, so both values come from the Neon Console (your project → a branch → **AI Gateway** tab), or from `neon env pull` / `neon dev`:

```bash
NEON_AI_GATEWAY_BASE_URL="https://<branch-id>-api.ai.<region>.aws.neon.tech"
NEON_AI_GATEWAY_TOKEN="nt_live_..."
```

## Usage

```ts
import { neon } from "@neon/ai-sdk-provider";
import { generateText } from "ai";

// Reads NEON_AI_GATEWAY_BASE_URL + NEON_AI_GATEWAY_TOKEN from the environment.
const { text } = await generateText({
  model: neon("gpt-5-4-mini"), // or "llama-4-maverick", "gemini-3-flash", …
  prompt: "Summarize Postgres for me.",
});
```

Or configure explicitly with `createNeon`:

```ts
import { createNeon } from "@neon/ai-sdk-provider";

const neon = createNeon({
  baseURL: process.env.NEON_AI_GATEWAY_BASE_URL,
  apiKey: process.env.NEON_AI_GATEWAY_TOKEN,
});
```

## Routing

| Model family | Endpoint | Why |
| --- | --- | --- |
| Anthropic (`claude-*`) | Messages API | Anthropic tools, structured output, and reasoning |
| OpenAI (`gpt-*`, `*-codex`) | Responses API | Codex, reasoning, and built-in tools such as image generation |
| Everything else (Gemini, Llama, Qwen, gpt-oss, ...) | Chat Completions API | one streaming interface across the remaining model families |

Routing matches on the model id.

## Capabilities

`generateText` and `streamText` work with any text model available to your branch. `generateObject`, `streamObject`, and single- or multi-step tool calls work with OpenAI (including Codex), Meta, Alibaba, and Zhipu AI models. Gemini currently supports `generateText` and `streamText`; structured output and multi-step tools are not supported. Vision input works on models that accept images.

Gemini accepts one system message per request, so for Gemini ids the provider joins the `system` option and every system message in `messages` into one, separated by a blank line, at the position of the first. Other models receive each system message unchanged.

Claude models use the Messages API. On both that route and Chat Completions the provider removes call options the gateway rejects and reports each one in `result.warnings` instead of failing the request — see [Dropped call options](#dropped-call-options). Unsupported Responses API storage options throw before a request is sent — see [Errors](#errors).

Which ids your branch serves is account-specific during the beta; `GET $NEON_AI_GATEWAY_BASE_URL/v1/models` is the authoritative list. `NeonChatModelId` accepts any string, so an id this package has not caught up with still works — and, equally, an id the gateway has retired still type-checks and fails at the gateway instead.

### Dropped call options

Upstream backends behind the gateway accept different subsets of the OpenAI-style parameters the AI SDK emits, and sending one an upstream rejects is a hard `400`. The provider drops those before the request and records a warning in `result.warnings`, so a call succeeds instead of failing on a parameter you passed in good faith.

These rules apply on the Anthropic Messages and Chat Completions routes. The Responses route (every `gpt-*` id) relies on the upstream OpenAI model's own stripping instead, so its behaviour and its warning wording are the AI SDK's rather than described here. `getNeonModelCapabilities` still answers for those ids, and the `gpt-5` and `gpt-6` rows below are what it reports rather than something this provider drops.

| Models | Dropped |
| --- | --- |
| Claude 4.7 and newer (`claude-opus-4-7`, `claude-opus-4-8`, `claude-opus-5`, `claude-sonnet-5`, `claude-fable-5`, `claude-fable-5-1`, `claude-fable-5-2`, `claude-haiku-5-5`, `claude-opus-5-5`, `claude-sonnet-5-5`, `claude-opus-5-6`, `claude-sonnet-5-6`) | `temperature`, `topP` |
| All Claude | `frequencyPenalty`, `presencePenalty`, `seed`, `reasoningEffort`, `providerOptions.anthropic.thinking.blockBinding`, and `topP` when you set both `temperature` and `topP` (Anthropic accepts only one) |
| `gpt-oss` | `frequencyPenalty`, `presencePenalty`, `seed`, `stopSequences` |
| Qwen, Gemma | `frequencyPenalty`, `presencePenalty`, `seed` |
| `glm-5-2`, `glm-5-3`, `glm-5-3-flash`, `glm-5-4`, `kimi-k3`, `kimi-k3-1-pro`, `kimi-k3-1-pro-fast` | `frequencyPenalty`, `presencePenalty` |
| Grok, DeepSeek | `frequencyPenalty`, `presencePenalty` |
| Meta Llama | `frequencyPenalty`, `presencePenalty`, `seed` |
| `gemini-3-5-flash-lite`, `gemini-3-1-flash-image`, `gemini-3-pro-image` | `frequencyPenalty`, `presencePenalty` |
| `gemini-3-7-flash`, `gemini-3-8-flash`, `gemini-4-argon`, `gemini-4-carbon`, `gemini-4-neon` | `temperature`, `topP`, `frequencyPenalty`, `presencePenalty` |
| `gemini-4-hydrogen`, `gemini-helium`, `gemini-nano-banana-2-1` | `temperature`, `topP`, `frequencyPenalty`, `presencePenalty`, `reasoningEffort` |
| `gemini-nano-banana-3` | `temperature`, `topP`, `frequencyPenalty`, `presencePenalty`, `seed`, `reasoningEffort` |
| Every other Gemini in the catalog | nothing |
| `gpt-5-5`, `gpt-5-5-pro`, `gpt-5-6-luna`, `gpt-5-6-sol`, `gpt-5-6-terra`, `gpt-6-astra`, `gpt-6-sol`, `gpt-6-luna`, `gpt-6-1-sol`, `gpt-6-1-terra`, `gpt-6-2-astra`, `gpt-6-2-sol`, `gpt-6-3-astra` (reported only; Responses strips these upstream) | `temperature`, `topP` |

On the Responses API, the gateway accepts `temperature` and `topP` only when reasoning effort is `none`, so the `gpt-*` rows describe each model's default effort. `gpt-6-astra`, `gpt-6-1-sol`, `gpt-6-2-astra`, `gpt-6-2-sol`, `gpt-6-3-astra`, and `gpt-5-5-pro` don't accept effort `none`, so they never accept either parameter. The upstream OpenAI model drops both for every `gpt-5*` and `gpt-6*` id, even when reasoning effort is `none`.

**`temperature` on a Claude 5 model therefore has no effect.** That is the gateway's behaviour, not a provider choice; sending it returns `does not support the temperature parameter`. Steer those models with Anthropic's own effort control instead — note that this is `effort`, not the OpenAI-style `reasoningEffort`, which every Claude id drops:

```typescript
await generateText({
  model: neon('claude-opus-5'),
  prompt: 'Plan a schema migration.',
  providerOptions: { anthropic: { effort: 'high' } }, // low | medium | high | xhigh | max
});
```

Query the rules directly rather than hardcoding them:

```typescript
import { getNeonModelCapabilities } from '@neon/ai-sdk-provider';

getNeonModelCapabilities('claude-opus-5').supportsTemperature; // false
getNeonModelCapabilities('gpt-6-astra').supportsTemperature; // false
getNeonModelCapabilities('glm-5-2').supportsPenalties; // false
```

**The rules are per model, not per family.** Some Gemini ids reject penalties while their siblings accept them, and `gemini-3-7-flash`, `gemini-3-8-flash`, `gemini-4-argon`, `gemini-4-carbon`, `gemini-4-hydrogen`, `gemini-4-neon`, `gemini-helium`, `gemini-nano-banana-2-1`, and `gemini-nano-banana-3` reject `temperature` and `topP` outright, so reading a row for "Gemini" is not enough; check the id. Every dropped-options table row was measured against the gateway rather than inherited from the upstream provider's own documentation, which disagrees in both directions.

A model none of these rules match is left untouched, so a brand-new id gets the gateway's own error rather than a guess. That is also why the table can lag: an id added since the last release inherits the permissive default until someone measures it.

## Embeddings

`neon.embeddingModel()` calls the gateway's OpenAI-compatible `/v1/embeddings` endpoint with the same base URL and token. It works with `embed()` and `embedMany()`.

```ts
import { neon } from "@neon/ai-sdk-provider";
import { embed, embedMany } from "ai";

const { embedding } = await embed({
  model: neon.embeddingModel("qwen3-embedding-0-6b"), // or "gte-large-en"
  value: "Neon branches are copy-on-write.",
});

const { embeddings } = await embedMany({
  model: neon.embeddingModel("qwen3-embedding-0-6b"),
  values: ["Scale to zero", "Instant restore", "Read replicas"],
  providerOptions: { neon: { dimensions: 256 } },
});
```

`qwen3-embedding-0-6b`, `gte-large-en`, and `bge-large-en` return 1024-dimensional vectors. `qwen3-embedding-0-6b` honors `providerOptions.neon.dimensions` for shorter vectors; `gte-large-en` and `bge-large-en` ignore it. The gateway accepts at most 150 inputs per request, so `embedMany()` splits larger lists into batches of 150. `NeonEmbeddingModelId` autocompletes the known ids; any other string is passed through to the gateway. `textEmbeddingModel()` is a deprecated alias.

## Decisions

`neon.decisionModel()` calls TypeSafe's System One decision models, such as Jev, on the gateway's `/typesafe/v1/systemone` endpoint with the same base URL and token. It works with AI SDK 7's `experimental_decide` and needs `ai@7.0.133` or newer; earlier 7.0 releases pass the decision state in a different shape.

```ts
import { neon } from "@neon/ai-sdk-provider";
import { experimental_decide as decide } from "ai";

const { answers } = await decide({
  model: neon.decisionModel("typesafeai-jev-1-14-0"),
  state: "I was charged twice this month.",
  questions: {
    billing: {
      type: "boolean",
      instructions: "Is the user asking about billing?",
      criteria: { true: "Billing related", false: "Not billing" },
    },
  },
});

answers.billing; // { type: "boolean", probability: 0.97 }
```

A `boolean` question is sent as a System One `noul` question; `choice` and `score` questions are sent as they are. Probabilities and scores come back rounded to two decimals, and the per-answer `confidence` System One reports for `choice` and `score` is in `providerMetadata.neon.confidence`. State can be text or JSON; file parts throw `UnsupportedFunctionalityError`.

System One models are rolling out to the gateway. `GET $NEON_AI_GATEWAY_BASE_URL/v1/models` lists the ones your branch serves, with `dialects: ["systemone"]`. `NeonDecisionModelId` accepts any string.

## Image generation

There is no `generateImage()` image-model endpoint. Images come from two kinds of models.

### Gemini image models

`gemini-3-pro-image`, `gemini-3-1-flash-image`, `gemini-nano-banana-2-1`, and `gemini-nano-banana-3` generate images directly. `gemini-nano-banana-3` returns `image/jpeg`, so take the file extension from `file.mediaType`. `generateText` and `streamText` return them in `result.files`:

```ts
import { writeFile } from "node:fs/promises";
import { generateText } from "ai";
import { neon } from "@neon/ai-sdk-provider";

const result = await generateText({
  model: neon("gemini-3-1-flash-image"),
  prompt: "Generate an image of a red apple on a wooden table",
});

for (const file of result.files) {
  if (file.mediaType.startsWith("image/")) {
    await writeFile("apple.png", file.uint8Array);
  }
}
```

With `streamText`, each image arrives as a `file` part on `fullStream`, and `await result.files` lists them all.

### OpenAI models

OpenAI models generate images with the Responses `image_generation` tool. Use `streamText`, since streaming returns the image as a `tool-result` part and avoids the gateway's non-streaming response-size cap and read timeout:

```ts
import { streamText } from "ai";
import { neon } from "@neon/ai-sdk-provider";

const result = streamText({
  model: neon("gpt-5-4-mini"),
  prompt: "Generate an image of a red apple on a wooden table",
  tools: { image: neon.tools.imageGeneration({ partialImages: 3 }) },
});

for await (const part of result.fullStream) {
  if (part.type === "tool-result" && "result" in part.output) {
    const png = Buffer.from(part.output.result as string, "base64");
    // save or use the image
  }
}
```

The image model defaults to `gpt-image-2`. Pass `model` to pick another one. `gpt-image-1` throws `UnsupportedFunctionalityError`, because OpenAI has deprecated it.

### Edit a generated image

The gateway does not support stored Responses API items (`store: true`, `previousResponseId`, or `conversation`), which the Responses API uses to reuse tool results across turns. For image edits, pass the returned bytes back as image input; otherwise the model does not receive the original image and generates a new one.

```ts
const first = await generateText({
  model: neon("gpt-5-4-mini"),
  prompt: "Generate an image of a plain red square.",
  tools: { image_generation: neon.tools.imageGeneration({ outputFormat: "jpeg" }) },
});

const generated = first.steps
  .flatMap((step) => step.toolResults)
  .find((result) => result.toolName === "image_generation");
const output = generated?.output;
if (
  !output ||
  typeof output !== "object" ||
  !("result" in output) ||
  typeof output.result !== "string"
) {
  throw new Error("Image generation did not return image bytes.");
}

// Pass it back as image content, not as conversation history.
await generateText({
  model: neon("gpt-5-4-mini"),
  tools: { image_generation: neon.tools.imageGeneration({ outputFormat: "jpeg" }) },
  messages: [
    {
      role: "user",
      content: [
        { type: "image", image: output.result, mediaType: "image/jpeg" },
        { type: "text", text: "Make that same square blue instead." },
      ],
    },
  ],
});
```

The same stateless limitation applies to other built-in Responses tools such as web search and code interpreter.

## Errors

A failed call rejects with the AI SDK's `APICallError`, and `error.message` carries the gateway's own reason rather than the bare HTTP status line:

```ts
import { APICallError, generateText } from "ai";

try {
  await generateText({ model: neon("gpt-5-4-mini"), maxOutputTokens: 1, prompt });
} catch (error) {
  if (APICallError.isInstance(error)) {
    error.message;      // "Invalid 'max_output_tokens': integer below minimum
                        //  value. Expected a value >= 16, but got 1 instead."
    error.responseBody; // the gateway's original body, including its error_code
  }
}
```

The provider normalizes JSON error responses so the gateway's reason lands on `error.message`. Errors delivered inside an open stream and non-JSON responses keep the HTTP status line; inspect `error.responseBody` for their payload.

On a `403`, `billing_country_required` means the organization needs a billing address. `region_restricted` means the model is unavailable in the organization's billing country. The error includes the billing steps for each plan. If the address is correct, choose an enabled open-weight model from the branch's `GET /v1/models` response. The catalog omits country-restricted models, so check the model ID there before retrying an unknown-model error.

Requests that cannot work are refused before they leave, with `UnsupportedFunctionalityError`:

| `providerOptions.openai` | Why |
| --- | --- |
| `store: true` or `store: null` | The Responses route is stateless and never persists items. `null` is not "omitted" — the AI SDK reads it as `true`. |
| `previousResponseId`, `conversation` | Nothing is stored for them to refer to. Send the full message history instead. |

Provider options are namespaced per route, which decides where the SDK reads them from:

| Route | Models | Namespace |
| --- | --- | --- |
| Responses | `gpt-*` (incl. Codex) | `openai` |
| Chat Completions | Gemini, Llama, Qwen, gpt-oss, … | `neon` |
| Anthropic Messages | `claude-*` | `anthropic` |

So `store` is only refused on the Responses route; the same option is ignored elsewhere.

## Limitations

- The gateway does not offer an image model endpoint, so `generateImage()` throws `NoSuchModelError`. Generate images with a Gemini image model through `generateText` or `streamText`, or with the Responses API's built-in `image_generation` tool through `neon.tools.imageGeneration()`. See [Image generation](#image-generation).
- Results from provider-executed tools (`neon.tools.imageGeneration`, and the other Responses built-ins) are not replayed to the gateway on a later step — see [Edit a generated image](#edit-a-generated-image).
- The Responses route is stateless, so the provider sends `store: false` and refuses `store: true`, `store: null`, `previousResponseId`, or `conversation` — see [Errors](#errors).
- **Claude 5.6 ties its reasoning to the conversation before it.** If you change the system prompt or an earlier message between requests, the next request can fail with `Invalid signature in thinking block`. Remove the reasoning parts from the earlier messages first:

  ```ts
  const history = messages.map((message) =>
    message.role === "assistant" && Array.isArray(message.content)
      ? { ...message, content: message.content.filter((part) => part.type !== "reasoning") }
      : message,
  );
  ```

## End-to-end tests

These run against a real gateway, so they need credentials — one of two ways:

```bash
cp .env.example .env
# Either NEON_API_KEY for a throwaway org, and the suite creates a project, mints a
# credential scoped to `ai_gateway:invoke`, and deletes both afterwards.
# Or NEON_AI_GATEWAY_BASE_URL + NEON_AI_GATEWAY_TOKEN from `neon env pull`, to run
# against a branch you already have.
pnpm test:e2e
```

A run with neither **fails**; it does not skip. The gateway is on every branch and needs no provisioning, so the API-key path is the one CI uses — no gateway token is stored as a secret.

The matrix covers one published catalog model per family (Anthropic, OpenAI, Codex, Gemini, Meta, Alibaba, Zhipu) across `generateText`, `streamText`, `generateObject`, tool calling, and `neon.tools.imageGeneration`. `generateObject` and tool calling run on the subset of families where they are verified (see [Capabilities](#capabilities)). A family whose representative id the branch does not serve skips its cases, and a single assertion fails the run listing exactly which pinned ids went missing — so a shrinking catalog is reported rather than silently reducing coverage. Model access is granted per account, so the account behind the key needs every id in `MATRIX_MODELS`. The suite also fetches the live `/v1/models` catalog and calls every currently enabled text model with `generateText` and every embedding model with `embed` and `embedMany`, on both AI SDK 6 and AI SDK 7.

### Short-lived bearer tokens

Use `getToken` when your application authenticates with short-lived tokens. It is
called before every HTTP request, including retries and streaming requests, and
takes precedence over `apiKey`, the token environment variable, and custom
Authorization headers. Token acquisition failures fail the request; they never
fall back to a static credential. The callback owns caching and refresh. Waiting
for it is limited to thirty seconds and respects the request's abort signal; this
does not impose a thirty-second limit on the subsequent inference request.

For Vercel Marketplace applications, use Vercel's maintained helper to discover
the linked Neon resource and manage token acquisition, caching, and refresh:

```ts
import { getIntegrationToken } from "@vercel/integrations";
import { createNeon } from "@neon/ai-sdk-provider";

const neon = createNeon({
  baseURL: process.env.NEON_AI_GATEWAY_BASE_URL,
  getToken: () => getIntegrationToken("neon"),
});
```

Other environments can supply their own asynchronous token callback.

Keep the provider on the application server. A bearer token grants access to its
Neon resource and must not be exposed to browser clients.
