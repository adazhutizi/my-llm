import { describe, expect, it } from 'vitest';
import {
  RAW_BASE64_MIN_LEN,
  stripInlineBase64,
} from '../src/utils/strip-base64.js';

// 生成确定的伪 base64(字母表内、指定长度),不依赖随机。
const b64 = (len: number) => 'A'.repeat(len);

describe('stripInlineBase64', () => {
  it('strips data-URL images (CC image_url / Responses input_image)', () => {
    const body = {
      model: 'gpt-4o',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: '这张图里有什么' },
            {
              type: 'image_url',
              image_url: { url: `data:image/png;base64,${b64(4000)}` },
            },
          ],
        },
      ],
    };
    const out = stripInlineBase64(body) as typeof body;
    const url = (out.messages[0].content as Array<{ image_url?: { url: string } }>)[1]
      .image_url!.url;
    // mime 保留、payload 替换为解码字节数占位符(4000 字符 → 3000B)
    expect(url).toBe('data:image/png;base64,<omitted 3000B>');
    // 文本与其余字段原样
    expect((out.messages[0].content as Array<{ text?: string }>)[0].text).toBe(
      '这张图里有什么',
    );
    expect(out.model).toBe('gpt-4o');
  });

  it('strips Anthropic-style bare source.data with media_type preserved', () => {
    const body = {
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'image',
              source: {
                type: 'base64',
                media_type: 'image/jpeg',
                data: b64(RAW_BASE64_MIN_LEN + 5),
              },
            },
          ],
        },
      ],
    };
    const out = stripInlineBase64(body) as typeof body;
    const source = (out.messages[0].content as Array<{ source: { media_type: string; data: string } }>)[0]
      .source;
    expect(source.media_type).toBe('image/jpeg');
    expect(source.data).toBe(`<omitted ${Math.floor(((RAW_BASE64_MIN_LEN + 5) * 3) / 4)}B base64>`);
  });

  it('strips OpenAI input_audio-style bare data fields (audio also inline binary)', () => {
    const body = { input_audio: { data: b64(5000), format: 'wav' } };
    const out = stripInlineBase64(body) as typeof body;
    expect(out.input_audio.data).toBe('<omitted 3750B base64>');
    expect(out.input_audio.format).toBe('wav');
  });

  it('leaves short bare "data" values alone even on the slow path', () => {
    // 同 body 混入一张真图(data URL)强制走 stringify→replace 慢路径,
    // 验证裸形态阈值:短的 data 字段不被误剥。
    const body = {
      data: b64(RAW_BASE64_MIN_LEN - 1),
      img: `data:image/png;base64,${b64(2000)}`,
    };
    const out = stripInlineBase64(body) as typeof body;
    expect(out.data).toBe(b64(RAW_BASE64_MIN_LEN - 1));
    expect(out.img).toBe('data:image/png;base64,<omitted 1500B>');
  });

  it('returns the SAME reference when no base64 present (fast path)', () => {
    const body = { model: 'x', messages: [{ role: 'user', content: 'hi' }] };
    expect(stripInlineBase64(body)).toBe(body);
  });

  it('returns the SAME reference for non-objects / null', () => {
    expect(stripInlineBase64(null)).toBeNull();
    expect(stripInlineBase64(undefined)).toBeUndefined();
    expect(stripInlineBase64('data:image/png;base64,AAAA')).toBe(
      'data:image/png;base64,AAAA',
    );
  });

  it('keeps https image URLs untouched (only inline base64 is stripped)', () => {
    const body = { url: 'https://example.com/a.png' };
    expect(stripInlineBase64(body)).toBe(body);
  });

  it('does NOT mutate the input object (passthrough转发上游必须拿到原图)', () => {
    const payload = b64(2000);
    const body = {
      messages: [{ content: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${payload}` } }] }],
    };
    stripInlineBase64(body);
    const url = (body.messages[0].content as Array<{ image_url: { url: string } }>)[0]
      .image_url.url;
    expect(url).toBe(`data:image/png;base64,${payload}`);
  });

  it('handles multiple images across deep nesting and mixed mimes', () => {
    const body = {
      messages: [
        { content: [{ image_url: { url: `data:image/jpeg;base64,${b64(1000)}` } }] },
        { content: [{ image_url: { url: `data:image/webp;base64,${b64(30)}` } }] },
      ],
    };
    const out = stripInlineBase64(body) as typeof body;
    const urls = out.messages.flatMap(
      (m) => (m.content as Array<{ image_url: { url: string } }>).map((p) => p.image_url.url),
    );
    expect(urls[0]).toBe('data:image/jpeg;base64,<omitted 750B>');
    expect(urls[1]).toBe('data:image/webp;base64,<omitted 22B>');
  });

  it('handles data URLs with intermediate params (charset)', () => {
    const body = { url: `data:text/plain;charset=utf-8;base64,${b64(2048)}` };
    const out = stripInlineBase64(body) as { url: string };
    expect(out.url).toBe('data:text/plain;charset=utf-8;base64,<omitted 1536B>');
  });

  it('survives bodies where "data" holds hex-looking strings below threshold', () => {
    const body = { data: 'a1b2c3'.repeat(100) }; // 600 chars < 阈值
    expect(stripInlineBase64(body)).toBe(body);
  });
});

// 视频场景(2026-12 补):data URL 带 codecs 等含点/逗号/引号的中间参数,
// 窄字符类会让整条漏剥——见 strip-base64.ts 的正则注释。
describe('stripInlineBase64 - video/audio data URLs with codec params', () => {
  it('strips video data URLs with codecs param (dots/commas/quotes)', () => {
    const body = { url: `data:video/mp4;codecs="avc1.42E01E,mp4a.40.2";base64,${b64(4000)}` };
    const out = stripInlineBase64(body) as { url: string };
    expect(out.url).toBe('data:video/mp4;codecs="avc1.42E01E,mp4a.40.2";base64,<omitted 3000B>');
  });

  it('strips audio data URLs and keeps format fields (multipart of AV stack)', () => {
    const body = {
      parts: [
        { type: 'video_url', video_url: { url: `data:video/webm;codecs=vp9;base64,${b64(2048)}` } },
        { type: 'input_audio', input_audio: { data: b64(1500), format: 'wav' } },
      ],
    };
    const out = stripInlineBase64(body) as typeof body;
    expect((out.parts[0].video_url as { url: string }).url).toBe(
      'data:video/webm;codecs=vp9;base64,<omitted 1536B>',
    );
    expect((out.parts[1].input_audio as { data: string }).data).toBe('<omitted 1125B base64>');
  });
});
