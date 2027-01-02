import type { ChatImage } from "../models/types.js";

export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
export const MAX_CHAT_IMAGES = 4;
export const MAX_EXTRACTED_TEXT_CHARS = 20_000;
export const MAX_IMAGE_EDGE = 1_568;
import { VISION_UNAVAILABLE_TH } from "../persona/i18n.js";

export const VISION_UNAVAILABLE_MESSAGE = VISION_UNAVAILABLE_TH;

export interface IngestedChatMedia {
  images: ChatImage[];
  extractedText: string;
  notes: string[];
}

export interface ChatImageInput {
  url?: string;
  base64?: string;
  mediaType?: string;
  filename?: string;
}
