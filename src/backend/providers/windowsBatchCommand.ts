/*
 * Batch quoting adapted from cross-spawn 7.1.0, lib/util/escape.js.
 * Copyright (c) 2018 Made With MOXY Lda <hello@moxy.studio>
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in
 * all copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
 * THE SOFTWARE.
 */

function noLineBreaks(value: string): void {
  if (/[\r\n]/.test(value)) throw new Error('Windows batch arguments cannot contain line breaks');
}

function batchArgument(value: string): string {
  noLineBreaks(value);
  let quoted = '"', backslashes = 0;
  for (const char of value) {
    if (char === '\\') { backslashes++; continue; }
    quoted += char === '"' ? '\\'.repeat(backslashes * 2) + '""' : '\\'.repeat(backslashes) + char;
    backslashes = 0;
  }
  return (quoted + '\\'.repeat(backslashes * 2) + '"').replace(/%/g, '%%cd:~,%');
}

export function windowsBatchCommand(command: string, args: string[]): string {
  noLineBreaks(command);
  if (command.includes('"')) throw new Error('Invalid Windows batch command');
  const binary = `"${command.replace(/%/g, '%%cd:~,%')}"`;
  return `"${[binary, ...args.map(batchArgument)].join(' ')}"`;
}
