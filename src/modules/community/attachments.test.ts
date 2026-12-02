import { describe, expect, it } from 'vitest';
import { HttpError } from '../../common/httpError.js';
import { contentMatchesType, validateAttachment } from './chatService.js';

const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const pdf = Buffer.from('%PDF-1.7\n...');

describe('chat attachments', () => {
  it('accepts photos and documents whose bytes match their type', () => {
    expect(validateAttachment({ originalname: 'C:\\fakepath\\court.png', mimetype: 'image/png', buffer: png }))
      .toMatchObject({ kind: 'IMAGE', mimeType: 'image/png', fileName: 'court.png' });
    expect(validateAttachment({ originalname: 'rules.pdf', mimetype: 'application/pdf', buffer: pdf }))
      .toMatchObject({ kind: 'FILE', fileName: 'rules.pdf' });
    expect(contentMatchesType(Buffer.from('Bring water.\n'), 'text/plain')).toBe(true);
  });

  it('rejects renamed files, unsupported types and empty files', () => {
    expect(() => validateAttachment({ originalname: 'photo.png', mimetype: 'image/png', buffer: pdf })).toThrow(HttpError);
    expect(() => validateAttachment({ originalname: 'run.exe', mimetype: 'application/x-msdownload', buffer: Buffer.from('MZ') })).toThrow(HttpError);
    expect(() => validateAttachment({ originalname: 'blank.pdf', mimetype: 'application/pdf', buffer: Buffer.alloc(0) })).toThrow(HttpError);
    expect(contentMatchesType(Buffer.from([0x41, 0x00, 0x42]), 'text/plain')).toBe(false);
  });

  it('strips control characters and quotes from file names', () => {
    expect(validateAttachment({ originalname: 'bad"\u0007name.png', mimetype: 'image/png', buffer: png }).fileName).toBe('badname.png');
  });
});
