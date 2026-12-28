import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

test('Kernel operations declare exactly the host members they use', () => {
  const root = fileURLToPath(new URL('../plugins/kernel/src/', import.meta.url));
  const files = ['run-queue', 'runner-output', 'remote-places', 'session-attachment', 'session-launch', 'session-control']
    .map(name => path.join(root, name + '.ts'));
  const program = ts.createProgram(files, { module: ts.ModuleKind.NodeNext, target: ts.ScriptTarget.ES2023, strict: true });
  const checker = program.getTypeChecker();
  for (const file of files) {
    const source = program.getSourceFile(file);
    const operations = source.statements.filter(n => ts.isFunctionDeclaration(n) && n.parameters[0]?.name.getText(source) === 'this');
    assert.ok(operations.length, file);
    for (const operation of operations) {
      const used = new Set();
      function inspect(node) {
        if (node.kind === ts.SyntaxKind.ThisKeyword) {
          assert.ok(ts.isPropertyAccessExpression(node.parent), 'Host members must be explicit in ' + operation.name.text);
          used.add(node.parent.name.text);
        }
        ts.forEachChild(node, inspect);
      }
      inspect(operation.body);
      const receiver = checker.getTypeAtLocation(operation.parameters[0]);
      const declared = checker.getPropertiesOfType(receiver).map(p => p.name);
      assert.deepEqual(declared.sort(), [...used].sort(), operation.name.text);
    }
  }
});
