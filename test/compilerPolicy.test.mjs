import { describe, it, expect } from 'vitest';
import { classifyCompiler, cppBinaryNames, majorOf, COMPILER_POLICY } from '../compiler-discovery.mjs';

describe('Compiler support policy (compiler-support.json)', () => {
  it('parses Java and gcc version strings into a major', () => {
    expect(majorOf('1.8.0_292')).toBe(8);
    expect(majorOf('21.0.12.1')).toBe(21);
    expect(majorOf('13.3.0')).toBe(13);
    expect(majorOf(null)).toBeNull();
  });

  it('classifies tested / untested / unsupported', () => {
    expect(classifyCompiler('java', 21).tier).toBe('tested');
    expect(classifyCompiler('java', 25).tier).toBe('untested'); // newer than tested: allowed with a warning
    expect(classifyCompiler('java', 8).tier).toBe('unsupported');
    expect(classifyCompiler('gcc', 13).tier).toBe('tested');
    expect(classifyCompiler('gcc', 7).tier).toBe('unsupported');
    expect(classifyCompiler('clang', 18).tier).toBe('tested');
    expect(classifyCompiler('appleClang', 15).tier).toBe('tested');
  });

  it('refuses compilers the runner cannot drive (MSVC cl.exe has different flags)', () => {
    expect(classifyCompiler('msvc', null).tier).toBe('unsupported');
    expect(classifyCompiler('unknown', 5).tier).toBe('unsupported');
  });

  it('keeps the policy file self-consistent', () => {
    const rules = [COMPILER_POLICY.java, COMPILER_POLICY.cpp.gcc, COMPILER_POLICY.cpp.clang, COMPILER_POLICY.cpp.appleClang];
    for (const r of rules) {
      expect(r.tested.every((v) => v >= r.min)).toBe(true);
      expect([...r.tested].sort((a, b) => a - b)).toEqual(r.tested);
    }
    expect(COMPILER_POLICY.reviewedOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('searches for every tested gcc and clang major by its versioned name', () => {
    const names = cppBinaryNames();
    expect(names.slice(0, 3)).toEqual(['g++', 'clang++', 'c++']);
    for (const n of COMPILER_POLICY.cpp.gcc.tested) expect(names).toContain(`g++-${n}`);
    for (const n of COMPILER_POLICY.cpp.clang.tested) expect(names).toContain(`clang++-${n}`);
    expect(names).toContain('x86_64-w64-mingw32-g++');
    expect(names.indexOf('g++-16')).toBeLessThan(names.indexOf('g++-9')); // newest first
  });
});
