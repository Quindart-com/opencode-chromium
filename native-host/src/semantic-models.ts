import { localModelCatalog,mergeModelCatalog } from "./model-catalog.ts";
import type { SemanticModel } from "./semantic-types.ts";
export const DEFAULT_MODEL_ID = "snowflake-arctic-embed-xs";
export const DEEP_MODEL_ID = "qwen3-0.6b-retrieval";
function snowflakeModel(size: "xs" | "m", description: string, parameters: string, dimensions: number): SemanticModel {
  const id = `snowflake-arctic-embed-${size}`;
  const baseModel = `Snowflake/${id}`;
  return {
    id,
    label: `Snowflake Arctic Embed ${size.toUpperCase()}`,
    ...(id === DEFAULT_MODEL_ID ? { default: true } : {}),
    description, parameters, contextLength: "512", dimensions,
    role: "adaptive",
    embedding: {
      id: baseModel, baseModel,
      dtype: "q8",
      pooling: "cls",
      dimensions, parameters,
      queryPrefix: "Represent this sentence for searching relevant passages: ",
    },
  };
}

export const SEMANTIC_MODELS: SemanticModel[] = [
  snowflakeModel("xs", "Default English page retrieval with a compact 22.6M parameter Snowflake embedding model. Use lexical or auto explicitly when lower latency is preferred.", "22.6M", 384),
  snowflakeModel("m", "Larger Snowflake retrieval model with stronger relevance at 768 dimensions. Choose it when quality matters more than local disk and memory footprint.", "108.9M", 768),
  {
    id: "embeddinggemma-300m",
    label: "Google EmbeddingGemma 300M",
    description: "Multilingual on-device embedding model with Matryoshka output dimensions (128/256/512/768). 256 dimensions is the recommended size-to-quality balance.",
    parameters: "308M",
    contextLength: "2048",
    dimensions: 256,
    role: "adaptive",
    embedding: {
      id: "onnx-community/embeddinggemma-300m-ONNX",
      baseModel: "google/embeddinggemma-300m",
      adapter: "embeddinggemma",
      dtype: "q4",
      supportedDtypes: ["q4", "q8"],
      pooling: "none",
      nativeDimensions: 768,
      supportedDimensions: [128, 256, 512, 768],
      defaultDimensions: 256,
      dimensions: 256,
      parameters: "308M",
      queryPrefix: "task: search result | query: ",
      documentPrefix: "title: none | text: ",
      promptVersion: "prompt-v1",
    },
  },
  {
    id: DEEP_MODEL_ID,
    label: "Qwen3 0.6B Retrieval + Reranker",
    description: "Current local retrieval stack: Qwen3 embeddings for broad page search plus Qwen3 reranking for the final relevant context.",
    parameters: "0.6B embedding + 0.6B reranker",
    contextLength: "32k",
    dimensions: 1024,
    role: "deep",
    embedding: {
      id: "onnx-community/Qwen3-Embedding-0.6B-ONNX",
      baseModel: "Qwen/Qwen3-Embedding-0.6B",
      dtype: "q8",
      pooling: "last_token",
      dimensions: 1024,
      parameters: "0.6B",
      task: "Given a browser automation task, retrieve relevant page elements, controls, content sections, and nearby context",
    },
    reranker: {
      id: "onnx-community/Qwen3-Reranker-0.6B-ONNX",
      baseModel: "Qwen/Qwen3-Reranker-0.6B",
      dtype: "q4",
      fallbackDtype: "q8",
      parameters: "0.6B",
      maxLength: 2048,
      instruction: "Given a browser automation task, rank page elements, controls, content sections, and nearby context by relevance",
    },
  },
];

export const semanticModels = (): SemanticModel[] => mergeModelCatalog(SEMANTIC_MODELS, localModelCatalog().semantic);
