import { describe, expect, it } from 'vitest';
import { detectFileType } from './fileUtils.js';
import { pickMainFile } from './mainFile.js';

const pick = (...names: string[]) => pickMainFile(names.map((fileName) => ({ fileName, fileType: detectFileType(fileName) })))?.fileName;

describe('pickMainFile', () => {
  it.each([
    ['a QOS package', ['manifest.sig', 'manifest.json', 'tool-1.0.tar.gz'], 'tool-1.0.tar.gz'],
    ['a signed checksum file', ['SHA256SUMS', 'SHA256SUMS.sigstore.json', 'app'], 'app'],
    ['a library with a cosign signature', ['lib.jar.sigstore.json', 'lib.jar'], 'lib.jar'],
    ['a GPG signature', ['app.tar.gz.asc', 'app.tar.gz'], 'app.tar.gz'],
    ['a program with documents', ['readme.txt', 'app.exe'], 'app.exe'],
    ['two programs', ['a.exe', 'b.exe'], 'a.exe'],
    ['only documents', ['readme.txt', 'notes.md'], 'readme.txt'],
    ['only a signature', ['app.sig'], 'app.sig'],
  ])('%s', (_name, files, expected) => expect(pick(...files)).toBe(expected));

  it('has nothing for an empty version', () => expect(pick()).toBeUndefined());
});
