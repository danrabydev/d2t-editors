import assert from "node:assert/strict";
import { test } from "node:test";
import { extractGoTest } from "./extract.ts";

const sample = `package sample

func TestCompile(t *testing.T) {
	opts := struct{ Context string }{Context: ctx}
	_ = opts
	testCases := []struct {
		name string
		text string
		files map[string]string
	}{
		{
			name: "basic",
			text: \`x: {
  shape: circle
}
\`,
		},
		{
			name: "joined",
			text: \`
x: |
	meow   \` + \`
|
\`,
			files: map[string]string{
				"ok.d2": \`step\`,
				"bad/../no.d2": "nope",
			},
		},
		{
			name: "quotes",
			text: "a: \\"b\\"\\n",
		},
		{
			name: "built",
			text: strings.Repeat("a:{", 3),
		},
	}
}

func testBoards(t *testing.T) {
	tca := []struct {
		name string
		run  func(t *testing.T)
	}{
		{
			name: "root",
			run: func(t *testing.T) {
				g, _ := assertCompile(t, \`layers: {
  one: { santa }
}
\`, "")
			},
		},
	}
}

func TestCalls(t *testing.T) {
	run(func(t testing.TB) {
		compile(t, \`x -> y\`)
	})
}
`;

test("extracts literals, concatenations, calls, and file maps", () => {
  const got = extractGoTest("d2compiler/compile_test.go", sample);
  assert.deepEqual(
    got.cases.map((item) => [item.name, item.test, item.text, item.files.map((file) => file.path)]),
    [
      ["basic", "TestCompile", "x: {\n  shape: circle\n}\n", []],
      ["joined", "TestCompile", "\nx: |\n\tmeow   \n|\n", ["ok.d2"]],
      ["quotes", "TestCompile", 'a: "b"\n', []],
      ["root", "testBoards", "layers: {\n  one: { santa }\n}\n", []],
      ["", "TestCalls", "x -> y", []],
    ],
  );
  assert.equal(got.skipped.length, 1);
  assert.match(got.skipped[0].reason, /string literal/);
  assert.equal(got.cases[0].id, "d2compiler/compile_test.go:13#TestCompile/basic");
});
