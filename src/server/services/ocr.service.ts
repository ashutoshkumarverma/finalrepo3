import { GoogleGenAI, Type } from '@google/genai';
import { ApiError } from '../utils/http.ts';

export interface ImeiOcrExtractionResult {
  imei1: string | null;
  imei2: string | null;
  rawText: string;
  confidence: 'HIGH' | 'MEDIUM' | 'LOW';
  provider: string;
  requiresSellerConfirmation: true;
  disclaimer: string;
}

export interface IImeiOcrExtractor {
  isConfigured(): boolean;
  extractFromImage(params: { buffer: Buffer; mimeType: string }): Promise<ImeiOcrExtractionResult>;
}

const OCR_DISCLAIMER =
  'Assisted OCR extraction is preliminary only. Extracted IMEI digits MUST be confirmed by the seller and independently verified against physical hardware and official checks before purchase approval.';

export class GeminiImeiOcrExtractor implements IImeiOcrExtractor {
  private readonly apiKey?: string;

  constructor(apiKey = process.env.GEMINI_API_KEY) {
    this.apiKey = apiKey?.trim() || undefined;
  }

  isConfigured(): boolean {
    return Boolean(this.apiKey);
  }

  async extractFromImage(params: { buffer: Buffer; mimeType: string }): Promise<ImeiOcrExtractionResult> {
    if (!this.apiKey) {
      throw new ApiError(
        503,
        'OCR_NOT_CONFIGURED',
        'Assisted IMEI OCR requires GEMINI_API_KEY on the server. Enter IMEI numbers manually.'
      );
    }

    const ai = new GoogleGenAI({
      apiKey: this.apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });

    const response = await ai.models.generateContent({
      model: 'gemini-4-hydrogen',
      contents: [
        {
          inlineData: {
            data: params.buffer.toString('base64'),
            mimeType: params.mimeType,
          },
        },
        {
          text: 'Extract any 15-digit IMEI 1 and IMEI 2 numbers visible on this phone screen, *#06# display, or IMEI sticker label. Return null for any slot not clearly readable.',
        },
      ],
      config: {
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            imei1: { type: Type.STRING, nullable: true },
            imei2: { type: Type.STRING, nullable: true },
            rawText: { type: Type.STRING },
            confidence: { type: Type.STRING, enum: ['HIGH', 'MEDIUM', 'LOW'] },
          },
          required: ['rawText', 'confidence'],
        },
      },
    });

    const rawJson = response.text?.trim();
    if (!rawJson) {
      throw new ApiError(502, 'OCR_EMPTY_RESPONSE', 'OCR service returned an empty response');
    }

    let parsed: { imei1?: string | null; imei2?: string | null; rawText?: string; confidence?: string };
    try {
      parsed = JSON.parse(rawJson) as { imei1?: string | null; imei2?: string | null; rawText?: string; confidence?: string };
    } catch {
      throw new ApiError(502, 'OCR_PARSE_FAILED', 'Unable to parse structured IMEI output from OCR service');
    }

    const cleanDigits = (v: unknown): string | null => {
      if (typeof v !== 'string') return null;
      const digits = v.replace(/\D/g, '');
      return digits.length === 15 ? digits : null;
    };

    const confidence =
      parsed.confidence === 'HIGH' || parsed.confidence === 'MEDIUM' || parsed.confidence === 'LOW'
        ? parsed.confidence
        : 'MEDIUM';

    return {
      imei1: cleanDigits(parsed.imei1),
      imei2: cleanDigits(parsed.imei2),
      rawText: String(parsed.rawText || ''),
      confidence,
      provider: 'GEMINI_VISION_OCR',
      requiresSellerConfirmation: true,
      disclaimer: OCR_DISCLAIMER,
    };
  }
}
