/**
 * The Web Models page's Add Provider catalog, reduced to the fields the TUI
 * list renders: id, display name, credential environment variables, wire
 * protocol, endpoint and documentation. Generated from
 * `packages/client/ui-settings-models/src/client/provider-presets.ts`
 * (models.dev mirror) in the Enpoi Host source; the Web stays the authority
 * for the full preset table (dashboard links, session headers, heavy rows).
 *
 * This is data, not policy: `readProviderRows()` still decides configured /
 * detected state from the Host directory and credential descriptions, and a
 * route absent here is still addable through the Custom form.
 *
 * Regenerate: node scripts/gen-provider-catalog.mjs [--from <host-src>]
 *
 * @module enpoi/provider-catalog
 */
export interface ProviderCatalogPreset {
  readonly id: string
  readonly name: string
  readonly env: readonly string[]
  readonly protocol: string
  readonly baseURL?: string
  readonly doc?: string
  readonly sessionHeader?: string
  readonly compat?: Readonly<Record<string, unknown>>
  readonly includeModels?: readonly string[]
  readonly keyless?: boolean
  readonly popular?: number
}

/** Mainstream provider presets in the Web Add Provider order. */
export const PROVIDER_CATALOG: readonly ProviderCatalogPreset[] = [
  {
    "id": "302ai",
    "name": "302.AI",
    "env": [
      "302AI_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.302.ai/v1",
    "doc": "https://doc.302.ai"
  },
  {
    "id": "fiftyx",
    "name": "50X",
    "env": [
      "FIFTYX_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.ai.50x.energy/v1",
    "doc": "https://ai.50x.energy/docs"
  },
  {
    "id": "abacus",
    "name": "Abacus",
    "env": [
      "ABACUS_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://routellm.abacus.ai/v1",
    "doc": "https://abacus.ai/help/api"
  },
  {
    "id": "abliteratedllm",
    "name": "AbliteratedLLM",
    "env": [
      "ABLITERATEDLLM_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.abliteratedllm.dev/v1",
    "doc": "https://abliteratedllm.dev/docs/models"
  },
  {
    "id": "abliteration-ai",
    "name": "abliteration.ai",
    "env": [
      "ABLIT_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.abliteration.ai/v1",
    "doc": "https://docs.abliteration.ai/models"
  },
  {
    "id": "above",
    "name": "above.dev",
    "env": [
      "ABOVE_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.above.dev/v1",
    "doc": "https://above.dev/docs"
  },
  {
    "id": "adaption",
    "name": "Adaption",
    "env": [
      "ADAPTION_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.prod.adaptionlabs.ai/api/v1",
    "doc": "https://docs.adaptionlabs.ai"
  },
  {
    "id": "adzuki",
    "name": "Adzuki AI",
    "env": [
      "ADZUKI_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://adzukiai.com/v1",
    "doc": "https://adzukiai.com/docs"
  },
  {
    "id": "agentrouter",
    "name": "AgentRouter",
    "env": [
      "AGENTROUTER_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://agentrouter.org/v1",
    "doc": "https://agentrouter.org/docs/opencode.html"
  },
  {
    "id": "agnes",
    "name": "Agnes AI",
    "env": [
      "AGNES_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://apihub.agnes-ai.com/v1",
    "doc": "https://agnes-ai.com/en/docs/overview"
  },
  {
    "id": "aipg",
    "name": "AI Power Grid",
    "env": [
      "AIPG_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.aipowergrid.io/v1",
    "doc": "https://aipowergrid.io/docs/integrations"
  },
  {
    "id": "aistupidlevel",
    "name": "AI Stupid Level",
    "env": [
      "AISTUPIDLEVEL_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://aistupidlevel.info/v1",
    "doc": "https://aistupidlevel.info/router/docs"
  },
  {
    "id": "ai-router",
    "name": "AI-ROUTER",
    "env": [
      "AI_ROUTER_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.ai-router.dev/v1",
    "doc": "https://ai-router.dev/openai-compatible-api-gateway/"
  },
  {
    "id": "aimlapi",
    "name": "AI/ML API",
    "env": [
      "AIMLAPI_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.aimlapi.com/v1",
    "doc": "https://docs.aimlapi.com"
  },
  {
    "id": "aiand",
    "name": "ai&",
    "env": [
      "AIAND_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.aiand.com/v1",
    "doc": "https://docs.aiand.com/"
  },
  {
    "id": "aigrow",
    "name": "AIGROW",
    "env": [
      "AIGROW_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://aigrow.gg/v1",
    "doc": "https://aigrow.gg/ai-api/guide"
  },
  {
    "id": "aihubmix",
    "name": "AIHubMix",
    "env": [
      "AIHUBMIX_API_KEY"
    ],
    "protocol": "openai-completions",
    "doc": "https://docs.aihubmix.com"
  },
  {
    "id": "ainetcafe",
    "name": "ainetcafe",
    "env": [
      "AINETCAFE_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://microquickjs.com/v1",
    "doc": "https://ainetcafe.com/k3/guides/"
  },
  {
    "id": "aixy",
    "name": "Aixy",
    "env": [
      "AIXY_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.aixy-gateway.com/v1",
    "doc": "https://docs.aixy-gateway.com/integrations/overview"
  },
  {
    "id": "aki-io",
    "name": "AKI.IO",
    "env": [
      "AKI_IO_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://aki.io/openai/v1",
    "doc": "https://aki.io/docs/"
  },
  {
    "id": "alibaba",
    "name": "Alibaba",
    "env": [
      "DASHSCOPE_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
    "doc": "https://www.alibabacloud.com/help/en/model-studio/models"
  },
  {
    "id": "alibaba-cn",
    "name": "Alibaba (China)",
    "env": [
      "DASHSCOPE_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://dashscope.aliyuncs.com/compatible-mode/v1",
    "doc": "https://www.alibabacloud.com/help/en/model-studio/models"
  },
  {
    "id": "alibaba-coding-plan",
    "name": "Alibaba Coding Plan",
    "env": [
      "ALIBABA_CODING_PLAN_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://coding-intl.dashscope.aliyuncs.com/v1",
    "doc": "https://www.alibabacloud.com/help/en/model-studio/coding-plan"
  },
  {
    "id": "alibaba-coding-plan-cn",
    "name": "Alibaba Coding Plan (China)",
    "env": [
      "ALIBABA_CODING_PLAN_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://coding.dashscope.aliyuncs.com/v1",
    "doc": "https://help.aliyun.com/zh/model-studio/coding-plan"
  },
  {
    "id": "alibaba-token-plan",
    "name": "Alibaba Token Plan",
    "env": [
      "ALIBABA_TOKEN_PLAN_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://token-plan.maas.qwencloudapi.com/compatible-mode/v1",
    "doc": "https://www.alibabacloud.com/help/en/model-studio/token-plan-overview"
  },
  {
    "id": "alibaba-token-plan-cn",
    "name": "Alibaba Token Plan (China)",
    "env": [
      "ALIBABA_TOKEN_PLAN_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1",
    "doc": "https://www.alibabacloud.com/help/zh/model-studio/token-plan-overview"
  },
  {
    "id": "amazon-bedrock",
    "name": "Amazon Bedrock",
    "env": [
      "AWS_ACCESS_KEY_ID",
      "AWS_SECRET_ACCESS_KEY",
      "AWS_REGION",
      "AWS_BEARER_TOKEN_BEDROCK"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://bedrock-runtime.us-east-1.amazonaws.com",
    "doc": "https://docs.aws.amazon.com/bedrock/latest/userguide/models-supported.html"
  },
  {
    "id": "ambient",
    "name": "Ambient",
    "env": [
      "AMBIENT_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.ambient.xyz/v1",
    "doc": "https://ambient.xyz"
  },
  {
    "id": "amd",
    "name": "AMD Token Factory (China)",
    "env": [
      "AMD_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://developer.amd.com.cn/radeon/api/v1",
    "doc": "https://developer.amd.com.cn/radeon/tokenfactory"
  },
  {
    "id": "amd-tokenlab",
    "name": "AMD Token Lab (Global)",
    "env": [
      "AMD_TOKENLAB_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.tokenlab.amd.com/v1",
    "doc": "https://notebooks.amd.com/tokenlab"
  },
  {
    "id": "anonrouter",
    "name": "AnonRouter",
    "env": [
      "ANONROUTER_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.anonrouter.ai/v1",
    "doc": "https://docs.anonrouter.ai/models"
  },
  {
    "id": "anthropic",
    "name": "Anthropic",
    "env": [
      "ANTHROPIC_API_KEY"
    ],
    "protocol": "anthropic-messages",
    "baseURL": "https://api.anthropic.com",
    "doc": "https://docs.anthropic.com/en/docs/about-claude/models",
    "popular": 3
  },
  {
    "id": "anyapi",
    "name": "AnyAPI",
    "env": [
      "ANYAPI_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.anyapi.ai/v1",
    "doc": "https://docs.anyapi.ai"
  },
  {
    "id": "apiko",
    "name": "APIKO",
    "env": [
      "APIKO_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.apiko.app/v1",
    "doc": "https://apiko.app/docs/introduction"
  },
  {
    "id": "arcee",
    "name": "Arcee",
    "env": [
      "ARCEE_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.arcee.ai/api/v1",
    "doc": "https://docs.arcee.ai"
  },
  {
    "id": "liquid",
    "name": "Architect Inference",
    "env": [
      "LIQUID_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://router.inference.ai.exchange/v1",
    "doc": "https://liquidinference.ai/docs"
  },
  {
    "id": "atomic-chat",
    "name": "Atomic Chat",
    "env": [
      "ATOMIC_CHAT_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "http://127.0.0.1:1337/v1",
    "doc": "https://atomic.chat"
  },
  {
    "id": "augure",
    "name": "Augure",
    "env": [
      "AUGURE_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.augureai.ca/v1",
    "doc": "https://augureai.ca/docs/api"
  },
  {
    "id": "auriko",
    "name": "Auriko",
    "env": [
      "AURIKO_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.auriko.ai/v1",
    "doc": "https://docs.auriko.ai"
  },
  {
    "id": "autarcho",
    "name": "Autarcho",
    "env": [
      "AUTARCHO_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.autarcho.com/v1",
    "doc": "https://autarcho.com/use/"
  },
  {
    "id": "azure",
    "name": "Azure",
    "env": [
      "AZURE_RESOURCE_NAME",
      "AZURE_API_KEY"
    ],
    "protocol": "openai-completions",
    "doc": "https://learn.microsoft.com/en-us/azure/ai-services/openai/concepts/models"
  },
  {
    "id": "azure-cognitive-services",
    "name": "Azure Cognitive Services",
    "env": [
      "AZURE_COGNITIVE_SERVICES_RESOURCE_NAME",
      "AZURE_COGNITIVE_SERVICES_API_KEY"
    ],
    "protocol": "openai-completions",
    "doc": "https://learn.microsoft.com/en-us/azure/ai-services/openai/concepts/models"
  },
  {
    "id": "bailing",
    "name": "Bailing",
    "env": [
      "BAILING_API_TOKEN"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.ant-ling.com/v1",
    "doc": "https://developer.ant-ling.com/zh-CN/docs"
  },
  {
    "id": "baseten",
    "name": "Baseten",
    "env": [
      "BASETEN_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://inference.baseten.co/v1",
    "doc": "https://docs.baseten.co/inference/model-apis/overview"
  },
  {
    "id": "bee",
    "name": "Bee by HEOSSI",
    "env": [
      "BEE_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.bee.heossi.com/bee",
    "doc": "https://bee.heossi.com/docs/sdks"
  },
  {
    "id": "berget",
    "name": "Berget.AI",
    "env": [
      "BERGET_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.berget.ai/v1",
    "doc": "https://api.berget.ai"
  },
  {
    "id": "blueclaw",
    "name": "Blue Claw",
    "env": [
      "BLUECLAW_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://openai.blueclaw.network/v1",
    "doc": "https://blueclaw.network"
  },
  {
    "id": "bothub",
    "name": "Bothub",
    "env": [
      "BOTHUB_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://openai.bothub.ru/v1",
    "doc": "https://bothub.ru/models"
  },
  {
    "id": "boundless",
    "name": "Boundless",
    "env": [
      "BOUNDLESS_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.inference.boundless.network/v1",
    "doc": "https://inference.boundless.network/models"
  },
  {
    "id": "bumo",
    "name": "Bumo Router",
    "env": [
      "BUMO_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://router.bumo.ai/v1",
    "doc": "https://bumo.ai/docs/api"
  },
  {
    "id": "byteplus",
    "name": "BytePlus ModelArk",
    "env": [
      "BYTEPLUS_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://ark.ap-southeast.bytepluses.com/api/v3",
    "doc": "https://docs.byteplus.com/en/docs/ModelArk/1529329"
  },
  {
    "id": "cedarllm",
    "name": "CedarLLM",
    "env": [
      "CEDARLLM_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.cedarllm.com/v1",
    "doc": "https://cedarllm.com/docs"
  },
  {
    "id": "cerebras",
    "name": "Cerebras",
    "env": [
      "CEREBRAS_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.cerebras.ai/v1",
    "doc": "https://inference-docs.cerebras.ai/models/overview"
  },
  {
    "id": "hyper",
    "name": "Charm Hyper",
    "env": [
      "HYPER_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://hyper.charm.land/v1",
    "doc": "https://hyper.charm.land"
  },
  {
    "id": "cheapaimodel",
    "name": "cheapaimodel",
    "env": [
      "CHEAPAIMODEL_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.cheapaimodel.ai/v1",
    "doc": "https://cheapaimodel.ai/docs"
  },
  {
    "id": "cheapest-token",
    "name": "CheapestToken",
    "env": [
      "CHEAPEST_TOKEN_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.cheapest-token.com/v1",
    "doc": "https://cheapest-token.com/docs/opencode"
  },
  {
    "id": "cheapllm",
    "name": "cheapllm.shop",
    "env": [
      "CHEAPLLM_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://cheapllm.shop/v1",
    "doc": "https://cheapllm.shop/docs"
  },
  {
    "id": "chutes",
    "name": "Chutes",
    "env": [
      "CHUTES_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://llm.chutes.ai/v1",
    "doc": "https://llm.chutes.ai/v1/models"
  },
  {
    "id": "claudinio",
    "name": "Claudinio",
    "env": [
      "CLAUDINIO_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.claudin.io/v1",
    "doc": "https://claudin.io"
  },
  {
    "id": "cline-pass",
    "name": "ClinePass",
    "env": [
      "CLINE_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.cline.bot/api/v1",
    "doc": "https://docs.cline.bot/getting-started/clinepass"
  },
  {
    "id": "cloudcode",
    "name": "CloudCode.ONE",
    "env": [
      "CLOUDCODE_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.cloudcode.one/v1",
    "doc": "https://cloudcode.one"
  },
  {
    "id": "cloudferro-sherlock",
    "name": "CloudFerro Sherlock",
    "env": [
      "CLOUDFERRO_SHERLOCK_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api-sherlock.cloudferro.com/openai/v1/",
    "doc": "https://docs.cloudferro.com/en/latest/sherlock/sherlock.html"
  },
  {
    "id": "cloudflare-ai-gateway",
    "name": "Cloudflare AI Gateway",
    "env": [
      "CLOUDFLARE_API_TOKEN",
      "CLOUDFLARE_ACCOUNT_ID",
      "CLOUDFLARE_GATEWAY_ID"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://gateway.ai.cloudflare.com/v1/{CLOUDFLARE_ACCOUNT_ID}/{CLOUDFLARE_GATEWAY_ID}/anthropic",
    "doc": "https://developers.cloudflare.com/ai-gateway/"
  },
  {
    "id": "cloudflare-workers-ai",
    "name": "Cloudflare Workers AI",
    "env": [
      "CLOUDFLARE_ACCOUNT_ID",
      "CLOUDFLARE_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.cloudflare.com/client/v4/accounts/{env:CLOUDFLARE_ACCOUNT_ID}/ai/v1",
    "doc": "https://developers.cloudflare.com/workers-ai/models/"
  },
  {
    "id": "cohere",
    "name": "Cohere",
    "env": [
      "COHERE_API_KEY"
    ],
    "protocol": "openai-completions",
    "doc": "https://docs.cohere.com/docs/models"
  },
  {
    "id": "concentrate",
    "name": "Concentrate",
    "env": [
      "CONCENTRATE_API_KEY"
    ],
    "protocol": "openai-responses",
    "baseURL": "https://api.concentrate.ai/v1",
    "doc": "https://concentrate.ai/docs"
  },
  {
    "id": "confidential-ai",
    "name": "Confidential AI",
    "env": [
      "CONFIDENTIAL_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.confidential.ai/v1",
    "doc": "https://confidential.ai/docs/inference-api/get-started"
  },
  {
    "id": "coralbricks",
    "name": "CoralBricks",
    "env": [
      "CORAL_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://inference.coralbricks.ai/v1",
    "doc": "https://www.coralbricks.ai/docs"
  },
  {
    "id": "wandb",
    "name": "CoreWeave",
    "env": [
      "WANDB_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.inference.wandb.ai/v1",
    "doc": "https://docs.coreweave.com/products/inference/serverless"
  },
  {
    "id": "cortecs",
    "name": "Cortecs",
    "env": [
      "CORTECS_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.cortecs.ai/v1",
    "doc": "https://api.cortecs.ai/v1/models"
  },
  {
    "id": "crossmodel",
    "name": "CrossModel",
    "env": [
      "CROSSMODEL_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.crossmodel.ai/v1",
    "doc": "https://www.crossmodel.ai/docs"
  },
  {
    "id": "crusoe",
    "name": "Crusoe",
    "env": [
      "CRUSOE_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.inference.crusoecloud.com/v1",
    "doc": "https://docs.crusoe.ai/serverless-inference/overview/index.html"
  },
  {
    "id": "drun",
    "name": "D.Run (China)",
    "env": [
      "DRUN_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://chat.d.run/v1",
    "doc": "https://www.d.run"
  },
  {
    "id": "daoxe",
    "name": "DaoXE",
    "env": [
      "DAOXE_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://daoxe.com/v1",
    "doc": "https://daoxe.com/pricing"
  },
  {
    "id": "databricks",
    "name": "Databricks",
    "env": [
      "DATABRICKS_HOST",
      "DATABRICKS_TOKEN"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://{env:DATABRICKS_HOST}/ai-gateway/mlflow/v1",
    "doc": "https://docs.databricks.com/aws/en/machine-learning/foundation-models/"
  },
  {
    "id": "deepinfra",
    "name": "Deep Infra",
    "env": [
      "DEEPINFRA_API_KEY"
    ],
    "protocol": "openai-completions",
    "doc": "https://deepinfra.com/models"
  },
  {
    "id": "deepseek",
    "name": "DeepSeek",
    "env": [
      "DEEPSEEK_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.deepseek.com",
    "doc": "https://api-docs.deepseek.com/quick_start/pricing"
  },
  {
    "id": "llmgateway",
    "name": "DevPass (LLM Gateway)",
    "env": [
      "LLMGATEWAY_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.llmgateway.io/v1",
    "doc": "https://llmgateway.io/docs"
  },
  {
    "id": "digitalocean",
    "name": "DigitalOcean",
    "env": [
      "DIGITALOCEAN_ACCESS_TOKEN"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://inference.do-ai.run/v1",
    "doc": "https://docs.digitalocean.com/products/gradient-ai-platform/details/models/"
  },
  {
    "id": "dinference",
    "name": "DInference",
    "env": [
      "DINFERENCE_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.dinference.com/v1",
    "doc": "https://dinference.com"
  },
  {
    "id": "dothoosh",
    "name": "DotHoosh",
    "env": [
      "DOTHOOSH_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://gateway.dothoosh.com/v1",
    "doc": "https://gateway.dothoosh.com/docs"
  },
  {
    "id": "doubleword",
    "name": "Doubleword",
    "env": [
      "DOUBLEWORD_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.doubleword.ai/v1",
    "doc": "https://docs.doubleword.ai/inference-api/models"
  },
  {
    "id": "ebcloud",
    "name": "EBCloud",
    "env": [
      "EBCLOUD_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://maas-api.ebcloud.com/v1",
    "doc": "https://docs.ebtech.com/ai/model-api.html"
  },
  {
    "id": "echo",
    "name": "Echo",
    "env": [
      "ECHO_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://echo.tracerml.ai/v1",
    "doc": "https://app.tracerml.ai/docs"
  },
  {
    "id": "edenai",
    "name": "Eden AI",
    "env": [
      "EDENAI_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.edenai.run/v3",
    "doc": "https://docs.edenai.co"
  },
  {
    "id": "empiriolabs",
    "name": "EmpirioLabs AI",
    "env": [
      "EMPIRIOLABS_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.empiriolabs.ai/v1",
    "doc": "https://docs.empiriolabs.ai"
  },
  {
    "id": "engy",
    "name": "engy",
    "env": [
      "ENGY_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.engy.ai/v1",
    "doc": "https://engy.ai/pricing"
  },
  {
    "id": "entrim",
    "name": "Entrim",
    "env": [
      "ENTRIM_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.entrim.ai/v1",
    "doc": "https://docs.entrim.ai/model-api/"
  },
  {
    "id": "evroc",
    "name": "evroc",
    "env": [
      "EVROC_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://models.think.evroc.com/v1",
    "doc": "https://docs.evroc.com/products/think/think.html"
  },
  {
    "id": "ezkielyna",
    "name": "Ezkielyna",
    "env": [
      "EZKIELYNA_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.ezkielyna.store/v1",
    "doc": "https://ezkielyna.store/models"
  },
  {
    "id": "fastrouter",
    "name": "FastRouter",
    "env": [
      "FASTROUTER_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://go.fastrouter.ai/api/v1",
    "doc": "https://fastrouter.ai/models"
  },
  {
    "id": "fireworks-ai",
    "name": "Fireworks AI",
    "env": [
      "FIREWORKS_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.fireworks.ai/inference/v1/",
    "doc": "https://fireworks.ai/docs/"
  },
  {
    "id": "fortytwo",
    "name": "Fortytwo",
    "env": [
      "FORTYTWO_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.fortytwo.network/v1",
    "doc": "https://docs.fortytwo.network/docs/models"
  },
  {
    "id": "freemodel",
    "name": "FreeModel",
    "env": [
      "FREEMODEL_API_KEY"
    ],
    "protocol": "anthropic-messages",
    "baseURL": "https://cc.freemodel.dev/v1",
    "doc": "https://freemodel.dev"
  },
  {
    "id": "frequency",
    "name": "Frequency",
    "env": [
      "FREQUENCY_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://llm.scalefrequency.com/v2",
    "doc": "https://docs.miraiminds.co/v2/llm"
  },
  {
    "id": "friendli",
    "name": "Friendli",
    "env": [
      "FRIENDLI_TOKEN"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.friendli.ai/serverless/v1",
    "doc": "https://friendli.ai/docs/guides/serverless_endpoints/introduction"
  },
  {
    "id": "frogbot",
    "name": "FrogBot",
    "env": [
      "FROGBOT_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://app.frogbot.ai/api/v1",
    "doc": "https://docs.frogbot.ai"
  },
  {
    "id": "gisoo",
    "name": "Gisoo",
    "env": [
      "GISOO_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://gisoo.pro/api/v1",
    "doc": "https://gisoo.pro/docs/models"
  },
  {
    "id": "github-copilot",
    "name": "GitHub Copilot",
    "env": [
      "COPILOT_GITHUB_TOKEN"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.githubcopilot.com",
    "doc": "https://docs.github.com/en/copilot",
    "popular": 4
  },
  {
    "id": "gitlab",
    "name": "GitLab Duo",
    "env": [
      "GITLAB_TOKEN"
    ],
    "protocol": "openai-completions",
    "doc": "https://docs.gitlab.com/user/duo_agent_platform/"
  },
  {
    "id": "gmicloud",
    "name": "GMI Cloud",
    "env": [
      "GMICLOUD_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.gmi-serving.com/v1",
    "doc": "https://docs.gmicloud.ai/inference-engine/api-reference/llm-api-reference"
  },
  {
    "id": "gnani",
    "name": "Gnani AI",
    "env": [
      "GNANI_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.vachana.ai/v1",
    "doc": "https://docs.gnani.ai/api/LLM/overview"
  },
  {
    "id": "google",
    "name": "Google",
    "env": [
      "GOOGLE_API_KEY",
      "GOOGLE_GENERATIVE_AI_API_KEY",
      "GEMINI_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://generativelanguage.googleapis.com/v1beta",
    "doc": "https://ai.google.dev/gemini-api/docs/models",
    "popular": 6
  },
  {
    "id": "graphn",
    "name": "GraphN",
    "env": [
      "GRAPHN_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://model.graphn.ai/v1",
    "doc": "https://graphn.ai/docs/getting-started"
  },
  {
    "id": "greenpt",
    "name": "GreenPT",
    "env": [
      "GREENPT_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.greenpt.ai/v1",
    "doc": "https://docs.greenpt.ai"
  },
  {
    "id": "groq",
    "name": "Groq",
    "env": [
      "GROQ_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.groq.com/openai/v1",
    "doc": "https://console.groq.com/docs/models"
  },
  {
    "id": "helicone",
    "name": "Helicone",
    "env": [
      "HELICONE_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://ai-gateway.helicone.ai/v1",
    "doc": "https://helicone.ai/models"
  },
  {
    "id": "hetzner",
    "name": "Hetzner",
    "env": [
      "HETZNER_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://inference.hetzner.com/v1",
    "doc": "https://docs.hetzner.com/ai/inference-api/overview"
  },
  {
    "id": "hopper",
    "name": "Hopper",
    "env": [
      "HOPPER_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.withhopper.com/v1",
    "doc": "https://withhopper.com/agents/deepseek-v4.1-flash-1017"
  },
  {
    "id": "hostinger-router",
    "name": "Hostinger Router",
    "env": [
      "HOSTINGER_ROUTER_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://router.hostinger.com/v1",
    "doc": "https://www.hostinger.com/ai-router"
  },
  {
    "id": "hpc-ai",
    "name": "HPC-AI",
    "env": [
      "HPC_AI_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.hpc-ai.com/inference/v1",
    "doc": "https://www.hpc-ai.com/doc/docs/quickstart/"
  },
  {
    "id": "huawei-maas",
    "name": "Huawei Cloud MAAS",
    "env": [
      "MAAS_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.modelarts-maas.com/openai/v1",
    "doc": "https://support.huaweicloud.com/model-call-maas/model-call-021.html"
  },
  {
    "id": "hubris",
    "name": "Hubris",
    "env": [
      "HUBRIS_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.hubris.pw/v1",
    "doc": "https://hubris.pro/models"
  },
  {
    "id": "huggingface",
    "name": "Hugging Face",
    "env": [
      "HF_TOKEN"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://router.huggingface.co/v1",
    "doc": "https://huggingface.co/docs/inference-providers"
  },
  {
    "id": "humain",
    "name": "HUMAIN",
    "env": [
      "HUMAIN_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.node.humainaic.com/v1",
    "doc": "https://platform.node.humain.com"
  },
  {
    "id": "impossibl",
    "name": "Impossibl",
    "env": [
      "IMPOSSIBL_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.impossibl.com/v1",
    "doc": "https://impossibl.com/docs/models"
  },
  {
    "id": "inception",
    "name": "Inception",
    "env": [
      "INCEPTION_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.inceptionlabs.ai/v1/",
    "doc": "https://docs.inceptionlabs.ai/get-started/models"
  },
  {
    "id": "inceptron",
    "name": "Inceptron",
    "env": [
      "INCEPTRON_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.inceptron.io/v1",
    "doc": "https://docs.inceptron.io"
  },
  {
    "id": "inco",
    "name": "Inco",
    "env": [
      "INCO_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.inco.ai/v1",
    "doc": "https://platform.inco.ai/docs"
  },
  {
    "id": "infer",
    "name": "Infer by Flow7",
    "env": [
      "INFER_API_KEY"
    ],
    "protocol": "openai-responses",
    "baseURL": "https://infer.flow7.org/v1",
    "doc": "https://infer.flow7.org/opencode"
  },
  {
    "id": "inferall",
    "name": "InferAll",
    "env": [
      "INFERALL_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.inferall.ai/v1",
    "doc": "https://inferall.ai/docs"
  },
  {
    "id": "inference",
    "name": "Inference",
    "env": [
      "INFERENCE_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.inference.net/v1",
    "doc": "https://inference.net/models/"
  },
  {
    "id": "inferenceapis",
    "name": "Inference APIs",
    "env": [
      "INFERENCEAPIS_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.inferenceapis.com/v1",
    "doc": "https://inferenceapis.com/models"
  },
  {
    "id": "inference-coop",
    "name": "Inference Cooperative",
    "env": [
      "INFERENCE_COOP_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://gateway.inference.coop/v1",
    "doc": "https://inference.coop"
  },
  {
    "id": "inferris",
    "name": "Inferris",
    "env": [
      "INFERRIS_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.inferris.ai/v1",
    "doc": "https://inferris.ai/developers.md"
  },
  {
    "id": "infersia",
    "name": "Infersia",
    "env": [
      "INFERSIA_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.infersia.com/v1",
    "doc": "https://infersia.com/models"
  },
  {
    "id": "inferx",
    "name": "InferX",
    "env": [
      "INFERX_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://model.inferx.net/endpoints/v1",
    "doc": "https://model.inferx.net/catalog/endpoints"
  },
  {
    "id": "infomaniak",
    "name": "Infomaniak",
    "env": [
      "INFOMANIAK_API_KEY",
      "INFOMANIAK_PRODUCT_ID"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.infomaniak.com/2/ai/{env:INFOMANIAK_PRODUCT_ID}/openai/v1",
    "doc": "https://www.infomaniak.com/en/hosting/ai-services/open-source-models"
  },
  {
    "id": "io-net",
    "name": "IO.NET",
    "env": [
      "IOINTELLIGENCE_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.intelligence.io.solutions/api/v1",
    "doc": "https://io.net/docs/guides/intelligence/io-intelligence"
  },
  {
    "id": "isoquant",
    "name": "Isoquant",
    "env": [
      "ISOQUANT_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.isoquant.ai/v1",
    "doc": "https://isoquant.ai/docs"
  },
  {
    "id": "iteracompute",
    "name": "IteraCompute",
    "env": [
      "ITERACOMPUTE_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.iteracompute.com/v1",
    "doc": "https://iteracompute.com/docs.html"
  },
  {
    "id": "jalapeno",
    "name": "Jalapeno Cloud",
    "env": [
      "JALAPENO_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.jalapeno-cloud.ai/v1",
    "doc": "https://www.jalapeno-cloud.ai/docs/"
  },
  {
    "id": "jiekou",
    "name": "Jiekou.AI",
    "env": [
      "JIEKOU_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.jiekou.ai/openai",
    "doc": "https://docs.jiekou.ai/docs/support/quickstart?utm_source=github_models.dev"
  },
  {
    "id": "joingonka",
    "name": "JoinGonka",
    "env": [
      "JOINGONKA_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://gate.joingonka.ai/v1",
    "doc": "https://gate.joingonka.ai/docs/models"
  },
  {
    "id": "jzstoken",
    "name": "JZSTOKEN",
    "env": [
      "JZSTOKEN_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://jzstoken.com/api/v1",
    "doc": "https://jzstoken.com"
  },
  {
    "id": "keln",
    "name": "Keln",
    "env": [
      "KELN_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.keln.ai/v1",
    "doc": "https://docs.keln.ai/models-pricing/"
  },
  {
    "id": "kenari",
    "name": "Kenari",
    "env": [
      "KENARI_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://kenari.id/v1",
    "doc": "https://kenari.id/docs"
  },
  {
    "id": "kilo",
    "name": "Kilo Gateway",
    "env": [
      "KILO_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.kilo.ai/api/gateway",
    "doc": "https://kilo.ai",
    "keyless": true
  },
  {
    "id": "kimchi",
    "name": "Kimchi Inference",
    "env": [
      "KIMCHI_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://llm.kimchi.dev/openai/v1",
    "doc": "https://docs.kimchi.dev/docs/model-apis-pricing"
  },
  {
    "id": "kimi-code-plan-global",
    "name": "Kimi For Coding (kimi.ai)",
    "env": [
      "KIMI_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.kimi.ai/coding/v1",
    "doc": "https://www.kimi.com/code/docs/en/kimi-code/models.html"
  },
  {
    "id": "kimi-code-plan-cn",
    "name": "Kimi For Coding (kimi.com)",
    "env": [
      "KIMI_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.kimi.com/coding/v1",
    "doc": "https://www.kimi.com/code/docs/en/kimi-code/models.html"
  },
  {
    "id": "kitani",
    "name": "Kitani",
    "env": [
      "KITANI_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.kitani.ai/v1",
    "doc": "https://kitani.ai/docs"
  },
  {
    "id": "klavo",
    "name": "Klavo AI",
    "env": [
      "KLAVO_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.klavo.ru/v1",
    "doc": "https://ai.klavo.ru/docs"
  },
  {
    "id": "klokintegration",
    "name": "klokintegration.se",
    "env": [
      "KLOKINTEGRATION_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api-gw.klok.ipaas.se/proxy/kloker-key/v1",
    "doc": "https://klokintegration.se/docs/ai-api"
  },
  {
    "id": "korouter",
    "name": "KoRouter",
    "env": [
      "KOROUTER_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://korouter.ai/v1",
    "doc": "https://korouter.ai/docs"
  },
  {
    "id": "kosmik",
    "name": "Kosmik Compute",
    "env": [
      "KOSMIK_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.koscompute.com/v1",
    "doc": "https://api.koscompute.com/docs/"
  },
  {
    "id": "kuae-cloud-coding-plan",
    "name": "KUAE Cloud Coding Plan",
    "env": [
      "KUAE_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://coding-plan-endpoint.kuaecloud.net/v1",
    "doc": "https://docs.mthreads.com/kuaecloud/kuaecloud-doc-online/coding_plan/"
  },
  {
    "id": "kunavo",
    "name": "Kunavo",
    "env": [
      "KUNAVO_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.kunavo.com/v1",
    "doc": "https://kunavo.com/docs/quickstart?utm_source=models.dev&utm_medium=directory"
  },
  {
    "id": "lithosai",
    "name": "LithosAI",
    "env": [
      "LITHOSAI_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.lithosai.cloud/v1",
    "doc": "https://docs.lithosai.com"
  },
  {
    "id": "llmgateway-providers",
    "name": "LLM Gateway",
    "env": [
      "LLMGATEWAY_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.llmgateway.io/v1",
    "doc": "https://llmgateway.io/docs"
  },
  {
    "id": "llmtr",
    "name": "LLMTR",
    "env": [
      "LLMTR_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://llmtr.com/v1",
    "doc": "https://llmtr.com/docs"
  },
  {
    "id": "lmstudio",
    "name": "LMStudio",
    "env": [
      "LMSTUDIO_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "http://127.0.0.1:1234/v1",
    "doc": "https://lmstudio.ai/models",
    "keyless": true
  },
  {
    "id": "logits",
    "name": "Logits",
    "env": [
      "LOGITS_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.logits.com/v1",
    "doc": "https://logits.com/docs"
  },
  {
    "id": "longcat",
    "name": "LongCat",
    "env": [
      "LONGCAT_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.longcat.chat/openai",
    "doc": "https://longcat.chat/platform/docs/"
  },
  {
    "id": "lowrouter",
    "name": "LowRouter",
    "env": [
      "LOWROUTER_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.lowrouter.ai/v1",
    "doc": "https://lowrouter.ai/docs/models/available"
  },
  {
    "id": "lucidquery",
    "name": "LucidQuery",
    "env": [
      "LUCIDQUERY_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.lucidquery.com/v1",
    "doc": "https://lucidquery.com/docs"
  },
  {
    "id": "lyceum",
    "name": "Lyceum",
    "env": [
      "LYCEUM_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.lyceum.technology/openai/v1",
    "doc": "https://docs.lyceum.technology/docs/inference/serverless"
  },
  {
    "id": "lynkr",
    "name": "Lynkr",
    "env": [
      "LYNKR_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "http://127.0.0.1:8081/v1",
    "doc": "https://github.com/Fast-Editor/Lynkr"
  },
  {
    "id": "mallard",
    "name": "Mallard AI",
    "env": [
      "MALLARD_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.mallardai.co.uk/v1",
    "doc": "https://mallardai.co.uk/docs/"
  },
  {
    "id": "meganova",
    "name": "Meganova",
    "env": [
      "MEGANOVA_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.meganova.ai/v1",
    "doc": "https://docs.meganova.ai"
  },
  {
    "id": "melious",
    "name": "Melious",
    "env": [
      "MELIOUS_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.melious.ai/v1",
    "doc": "https://melious.ai/docs/reference/models"
  },
  {
    "id": "meragpt",
    "name": "meraGPT",
    "env": [
      "MERAGPT_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://meragpt.com/v1",
    "doc": "https://meragpt.com/docs/models"
  },
  {
    "id": "merge-gateway",
    "name": "Merge Gateway",
    "env": [
      "MERGE_GATEWAY_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api-gateway.merge.dev/v1/ai-sdk",
    "doc": "https://docs.merge.dev/merge-gateway"
  },
  {
    "id": "meta",
    "name": "Meta",
    "env": [
      "META_MODEL_API_KEY"
    ],
    "protocol": "openai-responses",
    "baseURL": "https://api.meta.ai/v1",
    "doc": "https://dev.meta.ai/docs"
  },
  {
    "id": "minimax-cn",
    "name": "MiniMax (minimax.cn)",
    "env": [
      "MINIMAX_API_KEY"
    ],
    "protocol": "anthropic-messages",
    "baseURL": "https://api.minimax.cn/anthropic/v1",
    "doc": "https://platform.minimax.cn/docs/guides/quickstart-preparation"
  },
  {
    "id": "minimax",
    "name": "MiniMax (minimax.io)",
    "env": [
      "MINIMAX_API_KEY"
    ],
    "protocol": "anthropic-messages",
    "baseURL": "https://api.minimax.io/anthropic/v1",
    "doc": "https://platform.minimax.io/docs/guides/quickstart"
  },
  {
    "id": "minimax-cn-coding-plan",
    "name": "MiniMax Token Plan (minimax.cn)",
    "env": [
      "MINIMAX_API_KEY"
    ],
    "protocol": "anthropic-messages",
    "baseURL": "https://api.minimax.cn/anthropic/v1",
    "doc": "https://platform.minimaxi.com/docs/m-plan/intro"
  },
  {
    "id": "minimax-coding-plan",
    "name": "MiniMax Token Plan (minimax.io)",
    "env": [
      "MINIMAX_API_KEY"
    ],
    "protocol": "anthropic-messages",
    "baseURL": "https://api.minimax.io/anthropic/v1",
    "doc": "https://platform.minimax.io/docs/m-plan/intro"
  },
  {
    "id": "mistral",
    "name": "Mistral",
    "env": [
      "MISTRAL_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.mistral.ai",
    "doc": "https://docs.mistral.ai/getting-started/models/"
  },
  {
    "id": "mixlayer",
    "name": "Mixlayer",
    "env": [
      "MIXLAYER_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://models.mixlayer.ai/v1",
    "doc": "https://docs.mixlayer.com"
  },
  {
    "id": "moark",
    "name": "Moark",
    "env": [
      "MOARK_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://moark.com/v1",
    "doc": "https://moark.com/docs/openapi/v1#tag/%E6%96%87%E6%9C%AC%E7%94%9F%E6%88%90"
  },
  {
    "id": "modal",
    "name": "Modal",
    "env": [
      "MODAL_PROXY_TOKEN"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://inference.us-west.modal.direct/v1",
    "doc": "https://modal.com/docs/guide/endpoints"
  },
  {
    "id": "model-oracle-ai",
    "name": "Model Oracle AI",
    "env": [
      "MODEL_ORACLE_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.modeloracle.com/api/v1",
    "doc": "https://modeloracle.com/setup/"
  },
  {
    "id": "modelis",
    "name": "Modelis",
    "env": [
      "MODELIS_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://modelishub.com/v1",
    "doc": "https://modelishub.com/pricing"
  },
  {
    "id": "modelscope",
    "name": "ModelScope",
    "env": [
      "MODELSCOPE_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api-inference.modelscope.cn/v1",
    "doc": "https://modelscope.cn/docs/model-service/API-Inference/intro"
  },
  {
    "id": "modular",
    "name": "Modular",
    "env": [
      "MODULAR_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.modular.com/v1",
    "doc": "https://docs.modular.com/models"
  },
  {
    "id": "moneo",
    "name": "Moneo",
    "env": [
      "MONEO_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.moneo.one/v1",
    "doc": "https://moneo.one/api.html"
  },
  {
    "id": "moonshotai",
    "name": "Moonshot AI",
    "env": [
      "MOONSHOT_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.moonshot.ai/v1",
    "doc": "https://platform.kimi.ai/docs/api/chat"
  },
  {
    "id": "moonshotai-cn",
    "name": "Moonshot AI (China)",
    "env": [
      "MOONSHOT_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.moonshot.cn/v1",
    "doc": "https://platform.kimi.com/docs/api/chat"
  },
  {
    "id": "morph",
    "name": "Morph",
    "env": [
      "MORPH_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.morphllm.com/v1",
    "doc": "https://docs.morphllm.com/introduction"
  },
  {
    "id": "munito",
    "name": "Munito AI",
    "env": [
      "MUNITO_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.munito.ai/inference/v1",
    "doc": "https://docs.munito.ai/models"
  },
  {
    "id": "munito-eu",
    "name": "Munito AI (EU)",
    "env": [
      "MUNITO_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.eu.munito.ai/inference/v1",
    "doc": "https://docs.munito.ai/regions"
  },
  {
    "id": "nan",
    "name": "NaN",
    "env": [
      "NAN_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.nan.builders/v1",
    "doc": "https://nan.builders/docs/models"
  },
  {
    "id": "nano-gpt",
    "name": "NanoGPT",
    "env": [
      "NANO_GPT_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://nano-gpt.com/api/v1",
    "doc": "https://docs.nano-gpt.com"
  },
  {
    "id": "nearai",
    "name": "NEAR AI Cloud",
    "env": [
      "NEARAI_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://cloud-api.near.ai/v1",
    "doc": "https://docs.near.ai/"
  },
  {
    "id": "nebius",
    "name": "Nebius Token Factory",
    "env": [
      "NEBIUS_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.tokenfactory.nebius.com/v1",
    "doc": "https://docs.tokenfactory.nebius.com/"
  },
  {
    "id": "neon",
    "name": "Neon",
    "env": [
      "NEON_AI_GATEWAY_BASE_URL",
      "NEON_AI_GATEWAY_TOKEN"
    ],
    "protocol": "openai-completions",
    "baseURL": "{env:NEON_AI_GATEWAY_BASE_URL}/v1",
    "doc": "https://neon.com/docs"
  },
  {
    "id": "neosmith",
    "name": "NeoSmith",
    "env": [
      "NEOSMITH_API_KEY"
    ],
    "protocol": "openai-responses",
    "baseURL": "https://router.neosmith.ai/v1",
    "doc": "https://neosmith.ai/docs"
  },
  {
    "id": "neuralwatt",
    "name": "Neuralwatt",
    "env": [
      "NEURALWATT_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.neuralwatt.com/v1",
    "doc": "https://portal.neuralwatt.com/docs"
  },
  {
    "id": "nodecode",
    "name": "Nodecode",
    "env": [
      "NODECODE_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.nodecode.ai/v1",
    "doc": "https://nodecode.ai/docs/cyber"
  },
  {
    "id": "nokeep",
    "name": "nokeep",
    "env": [
      "NOKEEP_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://nokeep.ai/v1",
    "doc": "https://nokeep.ai/docs"
  },
  {
    "id": "nova",
    "name": "Nova",
    "env": [
      "NOVA_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.nova.amazon.com/v1",
    "doc": "https://nova.amazon.com/dev/documentation"
  },
  {
    "id": "novita-ai",
    "name": "Novita AI",
    "env": [
      "NOVITA_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.novita.ai/openai",
    "doc": "https://novita.ai/docs/guides/introduction"
  },
  {
    "id": "nvidia",
    "name": "Nvidia",
    "env": [
      "NVIDIA_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://integrate.api.nvidia.com/v1",
    "doc": "https://docs.api.nvidia.com/nim/"
  },
  {
    "id": "oathbreaker",
    "name": "Oathbreaker AI",
    "env": [
      "OATHBREAKER_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://oathbreaker.ai/v1",
    "doc": "https://oathbreaker.ai/docs"
  },
  {
    "id": "obscurify",
    "name": "Obscurify.ai",
    "env": [
      "OBSCURIFY_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://obscurify.ai/v1",
    "doc": "https://obscurify.ai/api-docs"
  },
  {
    "id": "oci",
    "name": "OCI Generative AI",
    "env": [
      "OCI_GENAI_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://inference.generativeai.us-chicago-1.oci.oraclecloud.com/openai/v1",
    "doc": "https://docs.oracle.com/en-us/iaas/Content/generative-ai/pretrained-models.htm"
  },
  {
    "id": "ofox",
    "name": "Ofox",
    "env": [
      "OFOX_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.ofox.ai/v1",
    "doc": "https://ofox.ai/docs"
  },
  {
    "id": "ollama",
    "name": "Ollama (Local)",
    "env": [
      "OLLAMA_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "http://127.0.0.1:11434/v1",
    "doc": "https://ollama.com",
    "keyless": true
  },
  {
    "id": "ollama-cloud",
    "name": "Ollama Cloud",
    "env": [
      "OLLAMA_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://ollama.com/v1",
    "doc": "https://docs.ollama.com/cloud"
  },
  {
    "id": "openai",
    "name": "OpenAI",
    "env": [
      "OPENAI_API_KEY"
    ],
    "protocol": "openai-responses",
    "baseURL": "https://api.openai.com/v1",
    "doc": "https://platform.openai.com/docs/models",
    "popular": 5
  },
  {
    "id": "opencode",
    "name": "OpenCode",
    "env": [
      "OPENCODE_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://opencode.ai/inference/openai/v1",
    "doc": "https://opencode.ai/v2/docs/console/models/",
    "sessionHeader": "x-opencode-session",
    "popular": 1
  },
  {
    "id": "opencode-go",
    "name": "OpenCode Go",
    "env": [
      "OPENCODE_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://opencode.ai/inference/go/openai/v1",
    "doc": "https://opencode.ai/v2/docs/console/go/",
    "sessionHeader": "x-opencode-session",
    "popular": 2
  },
  {
    "id": "openreason",
    "name": "OpenReason",
    "env": [
      "OPENREASON_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.openreason.app/v1",
    "doc": "https://openreason.app/docs"
  },
  {
    "id": "openrouter",
    "name": "OpenRouter",
    "env": [
      "OPENROUTER_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://openrouter.ai/api/v1",
    "doc": "https://openrouter.ai/models",
    "popular": 7
  },
  {
    "id": "opper",
    "name": "Opper",
    "env": [
      "OPPER_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.opper.ai/v3/compat",
    "doc": "https://opper.ai/models"
  },
  {
    "id": "orcarouter",
    "name": "OrcaRouter",
    "env": [
      "ORCAROUTER_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.orcarouter.ai/v1",
    "doc": "https://docs.orcarouter.ai"
  },
  {
    "id": "outerlabs",
    "name": "Outer Labs",
    "env": [
      "OUTERLABS_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.outerlabs.ai/v1",
    "doc": "https://outerlabs.ai/docs"
  },
  {
    "id": "ovhcloud",
    "name": "OVHcloud AI Endpoints",
    "env": [
      "OVHCLOUD_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://oai.endpoints.kepler.ai.cloud.ovh.net/v1",
    "doc": "https://www.ovhcloud.com/en/public-cloud/ai-endpoints/catalog//"
  },
  {
    "id": "paraloncloud",
    "name": "ParalonCloud",
    "env": [
      "PARALONCLOUD_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://paraloncloud.com/v1",
    "doc": "https://paraloncloud.com/docs/inference-api"
  },
  {
    "id": "unbiased",
    "name": "Pareto by Unbiased",
    "env": [
      "UNBIASED_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.unbiased.ai/v1",
    "doc": "https://unbiased.ai/developers/"
  },
  {
    "id": "pareto",
    "name": "Pareto Inference",
    "env": [
      "PARETO_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.paretoinference.com/v1",
    "doc": "https://docs.paretoinference.com/"
  },
  {
    "id": "pendra",
    "name": "Pendra",
    "env": [
      "PENDRA_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.pendra.ai/api/v1",
    "doc": "https://pendra.ai/docs/integrations/opencode"
  },
  {
    "id": "perplexity",
    "name": "Perplexity",
    "env": [
      "PERPLEXITY_API_KEY"
    ],
    "protocol": "openai-completions",
    "doc": "https://docs.perplexity.ai"
  },
  {
    "id": "perplexity-agent",
    "name": "Perplexity Agent",
    "env": [
      "PERPLEXITY_API_KEY"
    ],
    "protocol": "openai-responses",
    "baseURL": "https://api.perplexity.ai/v1",
    "doc": "https://docs.perplexity.ai/docs/agent-api/models"
  },
  {
    "id": "phala",
    "name": "Phala",
    "env": [
      "PHALA_AI_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://inference.phala.com/v1",
    "doc": "https://docs.phala.com/phala-cloud/confidential-ai/confidential-model/confidential-ai-api"
  },
  {
    "id": "phase",
    "name": "Phase Router",
    "env": [
      "PHASE_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://router.phase.xyz/v1",
    "doc": "https://router.phase.xyz/models"
  },
  {
    "id": "pioneer",
    "name": "Pioneer",
    "env": [
      "PIONEER_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.fastino.ai/v1",
    "doc": "https://agent.fastino.ai/llms.txt"
  },
  {
    "id": "poe",
    "name": "Poe",
    "env": [
      "POE_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.poe.com/v1",
    "doc": "https://creator.poe.com/docs/external-applications/openai-compatible-api"
  },
  {
    "id": "poolside",
    "name": "Poolside",
    "env": [
      "POOLSIDE_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://inference.poolside.ai/v1",
    "doc": "https://platform.poolside.ai"
  },
  {
    "id": "powerspring",
    "name": "Powerspring",
    "env": [
      "POWERSPRING_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.powerspring.eu/v1",
    "doc": "https://powerspring.eu/models"
  },
  {
    "id": "primalabs",
    "name": "PrimaLabs",
    "env": [
      "PRIMALABS_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.primalabs.ai/v1",
    "doc": "https://docs.primalabs.ai/inference/models"
  },
  {
    "id": "prime",
    "name": "Prime Inference",
    "env": [
      "PRIME_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.pinference.ai/api/v1",
    "doc": "https://docs.primeintellect.ai/inference/overview"
  },
  {
    "id": "privatemode-ai",
    "name": "Privatemode",
    "env": [
      "PRIVATEMODE_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "http://localhost:8080/v1",
    "doc": "https://docs.privatemode.ai/models/overview/"
  },
  {
    "id": "proxystacks",
    "name": "ProxyStacks Relay",
    "env": [
      "RELAY_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://proxystacks.com/v1",
    "doc": "https://proxystacks.com/en/docs/opencode"
  },
  {
    "id": "qihang-ai",
    "name": "QiHang",
    "env": [
      "QIHANG_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.qhaigc.net/v1",
    "doc": "https://www.qhaigc.net/docs"
  },
  {
    "id": "qiniu-ai",
    "name": "Qiniu",
    "env": [
      "QINIU_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.qnaigc.com/v1",
    "doc": "https://developer.qiniu.com/aitokenapi"
  },
  {
    "id": "qvac",
    "name": "QVAC",
    "env": [
      "QVAC_API_KEY"
    ],
    "protocol": "openai-completions",
    "doc": "https://docs.qvac.tether.io/cli/http-server/connection"
  },
  {
    "id": "rayline",
    "name": "Rayline",
    "env": [
      "RAYLINE_API_KEY"
    ],
    "protocol": "anthropic-messages",
    "baseURL": "https://api.rayline.ai/v1",
    "doc": "https://docs.rayline.ai/tools/opencode"
  },
  {
    "id": "reflection",
    "name": "Reflection",
    "env": [
      "REFLECTION_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.reflection.ai/openai/v1",
    "doc": "https://developers.reflection.ai/models"
  },
  {
    "id": "refuseless",
    "name": "Refuseless",
    "env": [
      "REFUSELESS_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.refuseless.com/v1",
    "doc": "https://docs.refuseless.com/models"
  },
  {
    "id": "regolo-ai",
    "name": "Regolo AI",
    "env": [
      "REGOLO_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.regolo.ai/v1",
    "doc": "https://docs.regolo.ai/"
  },
  {
    "id": "requesty",
    "name": "Requesty",
    "env": [
      "REQUESTY_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://router.requesty.ai/v1",
    "doc": "https://requesty.ai/solution/llm-routing/models"
  },
  {
    "id": "respan",
    "name": "Respan",
    "env": [
      "RESPAN_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://gateway.respan.ai/v1",
    "doc": "https://respan.ai/docs/gateway/overview"
  },
  {
    "id": "routing-run",
    "name": "routing.run",
    "env": [
      "ROUTING_RUN_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.routing.run/v1",
    "doc": "https://app.routing.run/docs"
  },
  {
    "id": "ruapi",
    "name": "RuAPI",
    "env": [
      "RUAPI_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://www.ruapi.ai/v1",
    "doc": "https://www.ruapi.ai/pricing?lng=en"
  },
  {
    "id": "runcrate",
    "name": "Runcrate",
    "env": [
      "RUNCRATE_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.runcrate.ai/v1",
    "doc": "https://www.runcrate.ai/docs/models/overview"
  },
  {
    "id": "runinfra",
    "name": "RunInfra",
    "env": [
      "RUNINFRA_GATEWAY_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.runinfra.ai/v1",
    "doc": "https://www.rightnowai.co/docs/open-models"
  },
  {
    "id": "sagg",
    "name": "SAGG",
    "env": [
      "SAGG_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.privatedeskai.com/v1",
    "doc": "https://api.privatedeskai.com/docs"
  },
  {
    "id": "sakana",
    "name": "Sakana AI",
    "env": [
      "SAKANA_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.sakana.ai/v1",
    "doc": "https://console.sakana.ai/models"
  },
  {
    "id": "salad-cloud",
    "name": "SaladCloud AI Gateway",
    "env": [
      "SALAD_CLOUD_API_KEY"
    ],
    "protocol": "openai-completions",
    "doc": "https://docs.salad.com/ai-gateway/explanation/overview"
  },
  {
    "id": "sambanova",
    "name": "SambaNova",
    "env": [
      "SAMBANOVA_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.sambanova.ai/v1",
    "doc": "https://docs.sambanova.ai/cloud/docs/get-started/supported-models"
  },
  {
    "id": "sandbase",
    "name": "SandBase",
    "env": [
      "SANDBASE_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.sandbase.ai/v1",
    "doc": "https://www.sandbase.ai/docs/model-api-reference/llm-models"
  },
  {
    "id": "sap-ai-core",
    "name": "SAP AI Core",
    "env": [
      "AICORE_SERVICE_KEY"
    ],
    "protocol": "openai-completions",
    "doc": "https://help.sap.com/docs/sap-ai-core"
  },
  {
    "id": "sarvam",
    "name": "Sarvam AI",
    "env": [
      "SARVAM_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.sarvam.ai/v2",
    "doc": "https://docs.sarvam.ai/api/token-factory/models"
  },
  {
    "id": "saygm",
    "name": "SayGM",
    "env": [
      "SAYGM_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.saygm.com/v1",
    "doc": "https://saygm.com"
  },
  {
    "id": "scaleway",
    "name": "Scaleway",
    "env": [
      "SCALEWAY_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.scaleway.ai/v1",
    "doc": "https://www.scaleway.com/en/docs/generative-apis/"
  },
  {
    "id": "scnet-token-plan",
    "name": "SCNet Token Plan",
    "env": [
      "SCNET_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.scnet.cn/api/llm/v1",
    "doc": "https://www.scnet.cn/ac/openapi/doc/2.0/moduleapi/plans/token-plan.html"
  },
  {
    "id": "scx-ai",
    "name": "SCX.ai",
    "env": [
      "SCX_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.scx.ai/v1",
    "doc": "https://platform.scx.ai/docs"
  },
  {
    "id": "sensenova",
    "name": "SenseNova (China)",
    "env": [
      "SENSENOVA_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://token.sensenova.cn/v1",
    "doc": "https://platform.sensenova.cn/docs"
  },
  {
    "id": "siliconflow",
    "name": "SiliconFlow",
    "env": [
      "SILICONFLOW_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.siliconflow.com/v1",
    "doc": "https://cloud.siliconflow.com/models"
  },
  {
    "id": "siliconflow-cn",
    "name": "SiliconFlow (China)",
    "env": [
      "SILICONFLOW_CN_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.siliconflow.cn/v1",
    "doc": "https://cloud.siliconflow.com/models"
  },
  {
    "id": "snowflake-cortex",
    "name": "Snowflake Cortex",
    "env": [
      "SNOWFLAKE_ACCOUNT",
      "SNOWFLAKE_CORTEX_PAT"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://{env:SNOWFLAKE_ACCOUNT}.snowflakecomputing.com/api/v2/cortex/v1",
    "doc": "https://docs.snowflake.com/en/user-guide/snowflake-cortex/cortex-rest-api"
  },
  {
    "id": "sokkan",
    "name": "SOKKAN Router",
    "env": [
      "SOKKAN_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://router.sokkan.ch/v1",
    "doc": "https://router.sokkan.ch/docs"
  },
  {
    "id": "xai",
    "name": "SpaceXSI",
    "env": [
      "XAI_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.x.ai/v1",
    "doc": "https://docs.x.ai/docs/models"
  },
  {
    "id": "sparrowcodes",
    "name": "SparrowCodes",
    "env": [
      "SPARROWCODES_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.sparrowcodes.com/v1",
    "doc": "https://sparrowcodes.com/models"
  },
  {
    "id": "stackit",
    "name": "STACKIT",
    "env": [
      "STACKIT_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.openai-compat.model-serving.eu01.onstackit.cloud/v1",
    "doc": "https://docs.stackit.cloud/products/data-and-ai/ai-model-serving/basics/available-shared-models"
  },
  {
    "id": "standardcompute",
    "name": "Standard Compute",
    "env": [
      "STANDARDCOMPUTE_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.stdcmpt.com/v1",
    "doc": "https://docs.standardcompute.com/models"
  },
  {
    "id": "steadyrouter",
    "name": "SteadyRouter",
    "env": [
      "STEADYROUTER_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.steadyrouter.com/v1",
    "doc": "https://www.steadyrouter.com/site/docs.html?utm_source=models.dev"
  },
  {
    "id": "stepfun",
    "name": "StepFun (China)",
    "env": [
      "STEPFUN_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.stepfun.com/v1",
    "doc": "https://platform.stepfun.com/docs/zh/overview/concept"
  },
  {
    "id": "stepfun-ai",
    "name": "StepFun (Global)",
    "env": [
      "STEPFUN_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.stepfun.ai/v1",
    "doc": "https://platform.stepfun.ai/docs/en/overview/concept"
  },
  {
    "id": "stepfun-step-plan",
    "name": "StepFun Step Plan (China)",
    "env": [
      "STEPFUN_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.stepfun.com/step_plan/v1",
    "doc": "https://platform.stepfun.com/docs/zh/step-plan/integrations/reasoning-api"
  },
  {
    "id": "stepfun-ai-step-plan",
    "name": "StepFun Step Plan (Global)",
    "env": [
      "STEPFUN_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.stepfun.ai/step_plan/v1",
    "doc": "https://platform.stepfun.ai/docs/en/step-plan/integrations/reasoning-api"
  },
  {
    "id": "stepping-stone",
    "name": "stepping stone AG",
    "env": [
      "STONEY_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://llm.stoney-cloud.com/v1",
    "doc": "https://www.stepping-stone.ch/en/products/artificial-intelligence"
  },
  {
    "id": "subconscious",
    "name": "Subconscious",
    "env": [
      "SUBCONSCIOUS_API_KEY"
    ],
    "protocol": "anthropic-messages",
    "baseURL": "https://api.subconscious.dev/v1",
    "doc": "https://docs.subconscious.dev"
  },
  {
    "id": "submodel",
    "name": "submodel",
    "env": [
      "SUBMODEL_INSTAGEN_ACCESS_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://llm.submodel.ai/v1",
    "doc": "https://submodel.gitbook.io"
  },
  {
    "id": "subq",
    "name": "SubQ",
    "env": [
      "SUBQ_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.subq.ai/v1",
    "doc": "https://docs.subq.ai/"
  },
  {
    "id": "superbot-gg",
    "name": "superbot",
    "env": [
      "SUPERBOT_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.superbot.gg/v1",
    "doc": "https://superbot.gg/api"
  },
  {
    "id": "synthetic",
    "name": "Synthetic",
    "env": [
      "SYNTHETIC_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.synthetic.new/openai/v1",
    "doc": "https://synthetic.new/pricing"
  },
  {
    "id": "synthorai",
    "name": "Synthorai",
    "env": [
      "SYNTHORAI_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://synthorai.io/v1",
    "doc": "https://synthorai.io/docs/"
  },
  {
    "id": "teamorouter",
    "name": "TeamoRouter",
    "env": [
      "TEAMOROUTER_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.teamorouter.com/v1",
    "doc": "https://teamorouter.com/docs/api-integration"
  },
  {
    "id": "teapot-router",
    "name": "Teapot Router",
    "env": [
      "TEAPOT_ROUTER_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.teapotrouter.com/v1",
    "doc": "https://teapotrouter.com/docs"
  },
  {
    "id": "tencent-coding-plan",
    "name": "Tencent Coding Plan (China)",
    "env": [
      "TENCENT_CODING_PLAN_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.lkeap.cloud.tencent.com/coding/v3",
    "doc": "https://cloud.tencent.com/document/product/1772/128947"
  },
  {
    "id": "tencent-token-plan",
    "name": "Tencent Token Plan",
    "env": [
      "TENCENT_TOKEN_PLAN_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://tokenhub.tencentmaas.com/plan/v3",
    "doc": "https://cloud.tencent.com/document/product/1823/130060"
  },
  {
    "id": "tencent-token-plan-intl",
    "name": "Tencent Token Plan (International)",
    "env": [
      "TENCENT_TOKEN_PLAN_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://tokenhub-intl.tencentcloudmaas.com/plan/v3",
    "doc": "https://intl.cloud.tencent.com/document/product/1300/81315"
  },
  {
    "id": "tencent-tokenhub",
    "name": "Tencent TokenHub",
    "env": [
      "TENCENT_TOKENHUB_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://tokenhub.tencentmaas.com/v1",
    "doc": "https://cloud.tencent.com/document/product/1823/130050"
  },
  {
    "id": "tensorx",
    "name": "TensorX",
    "env": [
      "TENSORX_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.tensorx.ai/v1",
    "doc": "https://docs.tensorx.ai/"
  },
  {
    "id": "tenstorrent",
    "name": "Tenstorrent",
    "env": [
      "TENSTORRENT_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://console.tenstorrent.com/v1",
    "doc": "https://console.tenstorrent.com"
  },
  {
    "id": "the-grid-ai",
    "name": "The Grid AI",
    "env": [
      "THEGRID_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.thegrid.ai/v1",
    "doc": "https://thegrid.ai/docs"
  },
  {
    "id": "therouter",
    "name": "TheRouter",
    "env": [
      "THEROUTER_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.therouter.ai/v1",
    "doc": "https://therouter.ai/docs/quickstart/"
  },
  {
    "id": "thinkingmachines",
    "name": "Thinking Machines",
    "env": [
      "TINKER_API_KEY"
    ],
    "protocol": "anthropic-messages",
    "baseURL": "https://tinker.thinkingmachines.dev/services/tinker-prod/anthropic/api/v1",
    "doc": "https://tinker-docs.thinkingmachines.ai/tinker/compatible-apis/anthropic/"
  },
  {
    "id": "tinfoil",
    "name": "Tinfoil",
    "env": [
      "TINFOIL_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://inference.tinfoil.sh/v1",
    "doc": "https://docs.tinfoil.sh"
  },
  {
    "id": "toapis",
    "name": "ToAPIs",
    "env": [
      "TOAPIS_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://toapis.com/v1",
    "doc": "https://docs.toapis.com"
  },
  {
    "id": "togetherai",
    "name": "Together AI",
    "env": [
      "TOGETHER_API_KEY"
    ],
    "protocol": "openai-completions",
    "doc": "https://docs.together.ai/docs/serverless-models"
  },
  {
    "id": "tokenharbor",
    "name": "Token Harbor",
    "env": [
      "TOKENHARBOR_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://tokenharbor.ai/v1",
    "doc": "https://tokenharbor.ai/docs"
  },
  {
    "id": "tokengo",
    "name": "TokenGo",
    "env": [
      "TOKENGO_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.tokengo.com/v1",
    "doc": "https://www.tokengo.com/docs"
  },
  {
    "id": "tokenify",
    "name": "Tokenify",
    "env": [
      "TOKENIFY_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.tokenify.dev/v1",
    "doc": "https://www.tokenify.dev/docs/"
  },
  {
    "id": "tokenlab",
    "name": "TokenLab",
    "env": [
      "TOKENLAB_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.tokenlab.sh/v1",
    "doc": "https://tokenlab.sh/docs"
  },
  {
    "id": "tokenrouter",
    "name": "TokenRouter",
    "env": [
      "TOKENROUTER_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.tokenrouter.com/v1",
    "doc": "https://www.tokenrouter.com/docs/tokenrouter-feature-guide/"
  },
  {
    "id": "tokenwatt",
    "name": "TokenWatt",
    "env": [
      "TOKENWATT_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.tokenwatt.io/v1",
    "doc": "https://www.tokenwatt.io/api.html"
  },
  {
    "id": "trustedrouter",
    "name": "TrustedRouter",
    "env": [
      "TRUSTEDROUTER_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.trustedrouter.com/v1",
    "doc": "https://trustedrouter.com/docs"
  },
  {
    "id": "trustedtokens",
    "name": "TrustedTokens",
    "env": [
      "TRUSTEDTOKENS_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.trustedtokens.eu/v1",
    "doc": "https://trustedtokens.eu/docs"
  },
  {
    "id": "umans-ai",
    "name": "Umans AI",
    "env": [
      "UMANS_AI_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.code.umans.ai/v1",
    "doc": "https://app.umans.ai/offers/code/docs/orgs"
  },
  {
    "id": "umans-ai-coding-plan",
    "name": "Umans AI Coding Plan",
    "env": [
      "UMANS_AI_CODING_PLAN_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.code.umans.ai/v1",
    "doc": "https://app.umans.ai/offers/code/docs"
  },
  {
    "id": "uncensuredai",
    "name": "UncensuredAI",
    "env": [
      "UNCENSURED_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://uncensuredai.com/v1",
    "doc": "https://uncensuredai.com/en/api/reference"
  },
  {
    "id": "unorouter",
    "name": "UnoRouter",
    "env": [
      "UNOROUTER_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.unorouter.com/v1",
    "doc": "https://unorouter.com/models"
  },
  {
    "id": "unrestricted",
    "name": "Unrestricted",
    "env": [
      "UNRESTRICTED_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.unrestricted.sh/v1",
    "doc": "https://unrestricted.sh/reference"
  },
  {
    "id": "uplinkswitch",
    "name": "UplinkSwitch",
    "env": [
      "UPLINKSWITCH_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.uplinkswitch.com/v1",
    "doc": "https://uplinkswitch.ai/models"
  },
  {
    "id": "upstage",
    "name": "Upstage",
    "env": [
      "UPSTAGE_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.upstage.ai/v1/solar",
    "doc": "https://developers.upstage.ai/docs/apis/chat"
  },
  {
    "id": "vancine",
    "name": "Vancine",
    "env": [
      "VANCINE_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://vancine.com/v1",
    "doc": "https://vancine.com/docs"
  },
  {
    "id": "venice",
    "name": "Venice AI",
    "env": [
      "VENICE_API_KEY"
    ],
    "protocol": "openai-completions",
    "doc": "https://docs.venice.ai"
  },
  {
    "id": "vercel",
    "name": "Vercel AI Gateway",
    "env": [
      "AI_GATEWAY_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://ai-gateway.vercel.sh/v1",
    "doc": "https://github.com/vercel/ai/tree/5eb85cc45a259553501f535b8ac79a77d0e79223/packages/gateway",
    "popular": 8
  },
  {
    "id": "vercel-token-pass",
    "name": "Vercel Token Pass",
    "env": [
      "VERCEL_TOKEN_PASS_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://ai-gateway.vercel.sh/v1",
    "doc": "https://vercel.com/docs/ai-gateway/token-pass/getting-started",
    "compat": {
      "vercelGatewayRouting": {
        "only": [
          "token-pass"
        ]
      }
    },
    "includeModels": [
      "zai/glm-5.3",
      "zai/glm-5.3-flash",
      "moonshotai/kimi-k3",
      "moonshotai/kimi-k3.1-pro",
      "deepseek/deepseek-v4.1-flash",
      "deepseek/deepseek-v4.1-flash-1017",
      "deepseek/deepseek-v4.1-flash-1214",
      "amazon/ergo-1.0"
    ]
  },
  {
    "id": "verda",
    "name": "Verda",
    "env": [
      "VERDA_INFERENCE_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://inference.verda.com/v1",
    "doc": "https://docs.verda.com/inference/quickstart/"
  },
  {
    "id": "google-vertex",
    "name": "Vertex",
    "env": [
      "GOOGLE_VERTEX_PROJECT",
      "GOOGLE_VERTEX_LOCATION",
      "GOOGLE_APPLICATION_CREDENTIALS"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://{location}-aiplatform.googleapis.com",
    "doc": "https://cloud.google.com/vertex-ai/generative-ai/docs/models"
  },
  {
    "id": "google-vertex-anthropic",
    "name": "Vertex (Anthropic)",
    "env": [
      "GOOGLE_VERTEX_PROJECT",
      "GOOGLE_VERTEX_LOCATION",
      "GOOGLE_APPLICATION_CREDENTIALS"
    ],
    "protocol": "anthropic-messages",
    "doc": "https://cloud.google.com/vertex-ai/generative-ai/docs/partner-models/claude"
  },
  {
    "id": "vispark",
    "name": "Vispark",
    "env": [
      "VISPARK_LAB_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.lab.vispark.in/v1",
    "doc": "https://lab.vispark.in/#vision"
  },
  {
    "id": "vivgrid",
    "name": "Vivgrid",
    "env": [
      "VIVGRID_API_KEY"
    ],
    "protocol": "openai-responses",
    "baseURL": "https://api.vivgrid.com/v1",
    "doc": "https://docs.vivgrid.com/models"
  },
  {
    "id": "volcengine",
    "name": "Volcengine Ark",
    "env": [
      "ARK_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://ark.cn-beijing.volces.com/api/v3",
    "doc": "https://www.volcengine.com/docs/82379/1330310"
  },
  {
    "id": "volcengine-coding-plan",
    "name": "Volcengine Ark Coding Plan",
    "env": [
      "ARK_CODING_PLAN_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://ark.cn-beijing.volces.com/api/coding/v3",
    "doc": "https://www.volcengine.com/docs/82379/1928261"
  },
  {
    "id": "vultr",
    "name": "Vultr",
    "env": [
      "VULTR_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.vultrinference.com/v1",
    "doc": "https://api.vultrinference.com/"
  },
  {
    "id": "wafer.ai",
    "name": "Wafer",
    "env": [
      "WAFER_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://pass.wafer.ai/v1",
    "doc": "https://docs.wafer.ai/serverless/models"
  },
  {
    "id": "wallaby",
    "name": "Wallaby",
    "env": [
      "WALLABY_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.wallabytoken.com/v1",
    "doc": "https://wallabytoken.com/docs"
  },
  {
    "id": "wally",
    "name": "Wally",
    "env": [
      "WALLY_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://inference.runanywhere.ai/v1",
    "doc": "https://docs.runanywhere.ai/wally-cloud/api"
  },
  {
    "id": "watsonx",
    "name": "watsonx.ai",
    "env": [
      "WATSONX_AI_APIKEY",
      "WATSONX_AI_PROJECT_ID"
    ],
    "protocol": "openai-completions",
    "doc": "https://www.ibm.com/docs/en/watsonx/saas?topic=solutions-supported-foundation-models"
  },
  {
    "id": "watt",
    "name": "Watt Cloud",
    "env": [
      "WATT_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.watt-cloud.com/v1",
    "doc": "https://www.watt-cloud.com/docs/"
  },
  {
    "id": "xiaomi",
    "name": "Xiaomi",
    "env": [
      "XIAOMI_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.xiaomimimo.com/v1",
    "doc": "https://platform.xiaomimimo.com/#/docs"
  },
  {
    "id": "xiaomi-token-plan-cn",
    "name": "Xiaomi Token Plan (China)",
    "env": [
      "XIAOMI_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://token-plan-cn.xiaomimimo.com/v1",
    "doc": "https://platform.xiaomimimo.com/#/docs"
  },
  {
    "id": "xiaomi-token-plan-ams",
    "name": "Xiaomi Token Plan (Europe)",
    "env": [
      "XIAOMI_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://token-plan-ams.xiaomimimo.com/v1",
    "doc": "https://platform.xiaomimimo.com/#/docs"
  },
  {
    "id": "xiaomi-token-plan-sgp",
    "name": "Xiaomi Token Plan (Singapore)",
    "env": [
      "XIAOMI_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://token-plan-sgp.xiaomimimo.com/v1",
    "doc": "https://platform.xiaomimimo.com/#/docs"
  },
  {
    "id": "xpersona",
    "name": "Xpersona",
    "env": [
      "XPERSONA_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://www.xpersona.co/v1",
    "doc": "https://www.xpersona.co/docs"
  },
  {
    "id": "xxapi",
    "name": "xxapi",
    "env": [
      "XXAPI_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://xxapi.ai/v1",
    "doc": "https://docs.xxapi.ai/opencode"
  },
  {
    "id": "zai",
    "name": "Z.AI",
    "env": [
      "ZHIPU_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.z.ai/api/paas/v4",
    "doc": "https://docs.z.ai/guides/overview/pricing"
  },
  {
    "id": "zai-coding-plan",
    "name": "Z.AI Coding Plan",
    "env": [
      "ZHIPU_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.z.ai/api/coding/paas/v4",
    "doc": "https://docs.z.ai/devpack/overview"
  },
  {
    "id": "zeldoc",
    "name": "Zeldoc",
    "env": [
      "ZELDOC_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.zeldoc.ai/v1",
    "doc": "https://docs.zeldoc.ai"
  },
  {
    "id": "zenifra",
    "name": "Zenifra",
    "env": [
      "ZENIFRA_AI_API_KEY",
      "ZENIFRA_AI_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://ai.zenifra.com/v1",
    "doc": "https://docs.zenifra.com"
  },
  {
    "id": "zenmux",
    "name": "ZenMux",
    "env": [
      "ZENMUX_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://zenmux.ai/api/v1",
    "doc": "https://docs.zenmux.ai"
  },
  {
    "id": "zerogpu",
    "name": "ZeroGPU",
    "env": [
      "ZEROGPU_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://api.zerogpu.ai/v1",
    "doc": "https://docs.zerogpu.ai/docs/model-catalog"
  },
  {
    "id": "zhipuai",
    "name": "Zhipu AI",
    "env": [
      "ZHIPU_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://open.bigmodel.cn/api/paas/v4",
    "doc": "https://docs.bigmodel.cn/cn/guide/start/pricing"
  },
  {
    "id": "zhipuai-coding-plan",
    "name": "Zhipu AI Coding Plan",
    "env": [
      "ZHIPU_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://open.bigmodel.cn/api/coding/paas/v4",
    "doc": "https://docs.bigmodel.cn/cn/coding-plan/overview"
  },
  {
    "id": "zro",
    "name": "Zro",
    "env": [
      "ZRO_API_KEY"
    ],
    "protocol": "openai-completions",
    "baseURL": "https://zro.moonmath.ai/v1",
    "doc": "https://zro.moonmath.ai/"
  }
] as const
