import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type Ast,
  type CalcScope,
  type CalcValue,
  contrastRatio,
  evaluate,
  formatCalcValue,
  parse,
  tokenize,
} from "./evaluate.ts";

const none: CalcScope = { get: () => undefined };
const withVars = (vars: Record<string, CalcValue | undefined>): CalcScope => ({
  get: (name) => vars[name],
});

function dump(ast: Ast): string {
  switch (ast.type) {
    case "binary":
      return `(${dump(ast.left)} ${ast.op} ${dump(ast.right)})`;
    case "unary":
      return `(${ast.op}${dump(ast.expr)})`;
    case "ternary":
      return `(${dump(ast.test)} ? ${dump(ast.then)} : ${dump(ast.else)})`;
    case "rate":
      return `(${dump(ast.expr)}/s)`;
    case "call":
      return `${ast.name}(${ast.args.map(dump).join(", ")})`;
    case "number":
      return String(ast.value);
    case "duration":
      return `${ast.amount}${ast.unit}`;
    case "string":
      return JSON.stringify(ast.value);
    case "boolean":
      return String(ast.value);
    case "color":
      return ast.hex;
    case "name":
      return ast.name;
    case "var":
      return `\${${ast.name}}`;
  }
}

const num = (expr: string, scope: CalcScope = none) => {
  const value = evaluate(expr, scope);
  assert.equal(typeof value, "number", expr);
  return value as number;
};

test("tokenizer splits numbers, units, strings, colors, vars, and operators", () => {
  assert.deepEqual(
    tokenize("200ms + 1.5s").map((tok) => `${tok.kind}:${tok.text}`),
    ["duration:200ms", "op:+", "duration:1.5s"],
  );
  assert.equal(tokenize("200ms")[0]?.unit, "ms");
  assert.equal(tokenize("1s")[0]?.unit, "s");
  assert.deepEqual(
    tokenize("2/s").map((tok) => tok.kind),
    ["number", "op", "name"],
  );
  assert.deepEqual(
    tokenize("2 / s").map((tok) => tok.text),
    ["2", "/", "s"],
  );
  const color = tokenize("#AbC")[0];
  assert.equal(color?.kind, "color");
  assert.equal(color?.text, "#AbC");
  assert.equal(tokenize("${ a.b-c }")[0]?.text, "a.b-c");
  assert.deepEqual(
    tokenize('!!"a\\nb"').map((tok) => tok.kind),
    ["op", "op", "string"],
  );
  assert.equal(tokenize('"a\\nb"')[0]?.str, "a\nb");
  assert.deepEqual(
    tokenize("1 == 2 != 3 <= 4 >= 5 < 6 > 7").filter((tok) => tok.kind === "op").map((tok) => tok.text),
    ["==", "!=", "<=", ">=", "<", ">"],
  );
  assert.equal(tokenize("true")[0]?.bool, true);
  assert.deepEqual(
    tokenize("1 === 2 !== 3 && 4 || 5 % 6").filter((tok) => tok.kind === "op").map((tok) => tok.text),
    ["===", "!==", "&&", "||", "%"],
  );
  assert.equal(tokenize(".5")[0]?.num, 0.5);
  assert.throws(() => tokenize("${}"), /empty variable name/);
  assert.throws(() => tokenize('"unterminated'), /unterminated string/);
  assert.throws(() => tokenize("#12"), /invalid hex color/);
  assert.throws(() => tokenize("@"), /unexpected character/);
});

test("parser binds operators by precedence and associativity", () => {
  assert.equal(dump(parse("2 + 3 * 4")), "(2 + (3 * 4))");
  assert.equal(dump(parse("(2 + 3) * 4")), "((2 + 3) * 4)");
  assert.equal(dump(parse("2 * 3 + 4")), "((2 * 3) + 4)");
  assert.equal(dump(parse("1 == 2 < 3")), "(1 == (2 < 3))");
  assert.equal(dump(parse("2 < 3 == 1")), "((2 < 3) == 1)");
  assert.equal(dump(parse("1 | 0 & 0")), "(1 | (0 & 0))");
  assert.equal(dump(parse("1 & 2 | 0")), "((1 & 2) | 0)");
  assert.equal(dump(parse("-2 * 3")), "((-2) * 3)");
  assert.equal(dump(parse("2 * -3")), "(2 * (-3))");
  assert.equal(dump(parse("!!0")), "(!(!0))");
  assert.equal(dump(parse("1 + 2/s")), "(1 + (2/s))");
  assert.equal(dump(parse("(2 + 2)/s")), "((2 + 2)/s)");
  assert.equal(dump(parse("false ? 1 : true ? 2 : 3")), "(false ? 1 : (true ? 2 : 3))");
  assert.equal(dump(parse("true ? false ? 1 : 2 : 3")), "(true ? (false ? 1 : 2) : 3)");
  assert.equal(num("2 + 3 * 4"), 14);
  assert.equal(num("(2 + 3) * 4"), 20);
  assert.equal(num("2 * 3 + 4"), 10);
  assert.equal(evaluate("2 + 3 * 4 == 14", none), true);
  assert.equal(evaluate("1 == 2 < 3", none), true);
  assert.equal(evaluate("1 === 2 < 3", none), false);
  assert.equal(evaluate("1 | 0 & 0", none), 1);
  assert.equal(evaluate("0 & 5 | 1", none), 1);
});

test("arithmetic is numeric and comparisons follow JavaScript", () => {
  assert.equal(num("4 / 2"), 2);
  assert.equal(num("5 / 2"), 2.5);
  assert.equal(num("0.1 + 0.2"), 0.3);
  assert.equal(num("-3 + 4"), 1);
  assert.equal(num("2 * -3"), -6);
  assert.equal(num("+5"), 5);
  assert.equal(num('"230" + 1'), 231);
  assert.equal(num('"230" * 2'), 460);
  assert.equal(num("true + 1"), 2);
  assert.equal(num("false + 1"), 1);
  assert.equal(num('"4" / "2"'), 2);
  assert.equal(num("5 % 2"), 1);
  assert.equal(evaluate("1 == 1", none), true);
  assert.equal(evaluate('1 == "1"', none), true);
  assert.equal(evaluate("true == 1", none), true);
  assert.equal(evaluate("false == 0", none), true);
  assert.equal(evaluate('"" == 0', none), true);
  assert.equal(evaluate("false == false", none), true);
  assert.equal(evaluate('1 === "1"', none), false);
  assert.equal(evaluate('1 !== "1"', none), true);
  assert.equal(evaluate("1 === 1", none), true);
  assert.equal(evaluate("1 != 2", none), true);
  assert.equal(evaluate('"a" < "b"', none), true);
  assert.equal(evaluate('"10" < "2"', none), true);
  assert.equal(evaluate("1 < 2", none), true);
  assert.equal(evaluate('1 < "2"', none), true);
  assert.equal(evaluate('"a" < 1', none), false);
  assert.equal(evaluate("2 <= 2", none), true);
  assert.equal(evaluate("3 > 4", none), false);
  assert.equal(evaluate("3 >= 3", none), true);
  assert.equal(evaluate("true && 2", none), 2);
  assert.equal(evaluate("0 || 4", none), 4);
  assert.equal(evaluate("1s === 1000ms", none), false);
  assert.throws(() => evaluate('"a" + "b"', none), /cannot add string and string/);
  assert.throws(() => evaluate('"a" + 1', none), /cannot add string and number/);
  assert.throws(() => evaluate("1 / 0", none), /division by zero/);
  assert.throws(() => evaluate("1 % 0", none), /modulo by zero/);
  assert.throws(() => evaluate("1 / 0s", none), /cannot mix a number and a duration|division by zero|cannot use/);
  assert.throws(() => evaluate('"a" + 1s', none), /cannot add string and duration/);
});

test("truthiness, defaults, and null propagation", () => {
  assert.equal(evaluate("!0", none), true);
  assert.equal(evaluate('!""', none), true);
  assert.equal(evaluate("!false", none), true);
  assert.equal(evaluate("!1", none), false);
  assert.equal(evaluate('!!""', none), false);
  assert.equal(evaluate("!!1", none), true);
  assert.equal(evaluate('!!" "', none), true);
  assert.equal(evaluate("0 | 10", none), 10);
  assert.equal(evaluate('"" | "x"', none), "x");
  assert.equal(evaluate("false | true", none), true);
  assert.equal(evaluate('"hi" | "x"', none), "hi");
  assert.equal(evaluate("0 & 5", none), 0);
  assert.equal(evaluate('"hi" & "x"', none), "x");
  assert.equal(evaluate('"" & "x"', none), "");
  assert.equal(evaluate("${a} | 10", none), 10);
  assert.equal(evaluate("${a} & 10", none), undefined);
  assert.equal(evaluate("${a} + 1", none), undefined);
  assert.equal(evaluate("1 + ${a}", none), undefined);
  assert.equal(evaluate("${a} * 5", none), undefined);
  assert.equal(evaluate("${a} == 0", none), false);
  assert.equal(evaluate('${a} == ""', none), false);
  assert.equal(evaluate("${a} == ${b}", none), true);
  assert.equal(evaluate("${a} != ${b}", none), false);
  assert.equal(evaluate("${a} < 1", none), undefined);
  assert.equal(evaluate("red", none, "scope"), undefined);
  assert.equal(evaluate("n + 1", withVars({ n: "230" }), "scope"), 231);
  assert.throws(() => evaluate("notacolor", none), /unknown name/);
  assert.equal(evaluate("rgb(${a}, 0, 0)", none), undefined);
  assert.equal(evaluate("lighten(${a}, 10)", none), undefined);
  const zero = withVars({ n: 0, s: "" });
  assert.equal(evaluate("${n} | 4", zero), 4);
  assert.equal(evaluate("${s} | 4", zero), 4);
  assert.equal(evaluate("${kept} | 4", withVars({ kept: "no" })), "no");
});

test("ternary short-circuits and associates to the right", () => {
  assert.equal(num("true ? 1 : 2"), 1);
  assert.equal(num("false ? 1 : 2"), 2);
  assert.equal(num("0 ? 1 : 2"), 2);
  assert.equal(num("${a} ? 1 : 2"), 2);
  assert.equal(num("true ? 1 : 1 / 0"), 1);
  assert.equal(num("false ? 1 / 0 : 2"), 2);
  assert.equal(evaluate("false & (1 / 0)", none), false);
  assert.equal(evaluate("true | (1 / 0)", none), true);
  assert.equal(evaluate("0 & (1 / 0)", none), 0);
  assert.equal(num("true ? false ? 1 : 2 : 3"), 2);
  assert.equal(num("false ? 1 : true ? 2 : 3"), 2);
  assert.equal(num("false ? 1 : false ? 2 : 3"), 3);
});

test("durations keep the left unit and rates stay rates", () => {
  assert.equal(formatCalcValue(evaluate("1s + 200ms", none)), "1.2s");
  assert.equal(formatCalcValue(evaluate("200ms + 1s", none)), "1200ms");
  assert.equal(formatCalcValue(evaluate("1s * 2", none)), "2s");
  assert.equal(formatCalcValue(evaluate("2 * 1s", none)), "2s");
  assert.equal(formatCalcValue(evaluate("1s / 2", none)), "0.5s");
  assert.equal(formatCalcValue(evaluate("200ms * 2", none)), "400ms");
  assert.equal(formatCalcValue(evaluate("-1s", none)), "-1s");
  assert.equal(evaluate("1s == 1000ms", none), true);
  assert.equal(evaluate("1s > 500ms", none), true);
  assert.equal(evaluate("500ms < 1s", none), true);
  assert.equal(evaluate("1s != 1000ms", none), false);
  assert.equal(evaluate('1s == "1s"', none), false);
  assert.equal(evaluate("1s / 500ms", none), 2);
  assert.equal(formatCalcValue(evaluate("1/s + 1/s", none)), "2/s");
  assert.equal(formatCalcValue(evaluate("2 / s", none)), "2/s");
  assert.equal(formatCalcValue(evaluate("(2 + 2)/s", none)), "4/s");
  assert.equal(formatCalcValue(evaluate("2/s * 3", none)), "6/s");
  assert.equal(formatCalcValue(evaluate("4/s / 2", none)), "2/s");
  assert.equal(formatCalcValue(evaluate("0s | 5", none)), "5");
  assert.equal(formatCalcValue(evaluate("1s | 5", none)), "1s");
  assert.equal(formatCalcValue(evaluate("0/s | 2", none)), "2");
  assert.throws(() => evaluate("1s + 2/s", none), /cannot mix rate and duration/);
  assert.throws(() => evaluate("2/s - 1s", none), /cannot mix rate and duration/);
  assert.throws(() => evaluate("1 + 1s", none), /cannot mix a number and a duration/);
  assert.throws(() => evaluate("1 + 2/s", none), /cannot mix a number and a rate/);
  assert.throws(() => evaluate("1s / 0", none), /division by zero/);
  assert.throws(() => evaluate("2/s / 0", none), /division by zero/);
});

test("color literals and color functions", () => {
  const hex = (expr: string) => {
    const value = evaluate(expr, none);
    assert.equal(typeof value, "object");
    assert.equal(value && typeof value === "object" && value.type, "color");
    return value && typeof value === "object" && value.type === "color" ? value.hex : "";
  };
  assert.equal(hex("rgb(255, 0, 0)"), "#ff0000");
  assert.equal(hex("rgb(0, 128, 255)"), "#0080ff");
  assert.equal(hex("rgba(255, 0, 0, 1)"), "#ff0000");
  assert.equal(hex("hsl(0, 100, 50)"), "#ff0000");
  assert.equal(hex("hsl(120, 100, 50)"), "#00ff00");
  assert.equal(hex("hsl(240, 100, 50)"), "#0000ff");
  assert.equal(hex("#fff"), "#ffffff");
  assert.equal(hex("#ABC"), "#aabbcc");
  assert.equal(hex("#ffffffff"), "#ffffff");
  assert.equal(hex("red"), "#ff0000");
  assert.equal(hex("Red"), "#ff0000");
  assert.equal(hex("lighten(red, 10)"), "#ff3333");
  assert.equal(hex("lighten(#000000, 100)"), "#ffffff");
  assert.equal(hex("lighten(#123456, 0)"), "#123456");
  assert.equal(hex("darken(#ffffff, 100)"), "#000000");
  assert.equal(hex("darken(red, 10)"), "#cc0000");
  assert.equal(formatCalcValue(evaluate("red", none)), '"#ff0000"');
  assert.equal(formatCalcValue(evaluate('"#fff"', none)), '"#fff"');
  assert.equal(evaluate("red == #ff0000", none), true);
  assert.equal(evaluate("#fff == #ffffff", none), true);
  assert.equal(evaluate('"#ff0000" == #ff0000', none), true);
  assert.equal(evaluate('"#ff0000" === #ff0000', none), false);
  assert.equal(evaluate('"red" == #ff0000', none), true);
  assert.equal(evaluate('"red" == "#ff0000"', none), true);
  assert.equal(evaluate('"#fff" == "#ffffff"', none), true);
  assert.equal(evaluate('"red" == "blue"', none), false);
  assert.equal(evaluate('"red" === #ff0000', none), false);
  assert.equal(evaluate('"hello" == "hello"', none), true);
  assert.equal(formatCalcValue(evaluate("#000 | 1", none)), '"#000000"');
  assert.throws(() => evaluate("rgba(255, 0, 0, 0.5)", none), /style\.opacity/);
  assert.throws(() => evaluate("rgba(255, 0, 0, 0)", none), /style\.opacity/);
  assert.throws(() => evaluate("rgba(255, 0, 0, 2)", none), /between 0 and 1/);
  assert.throws(() => evaluate("#ffffff80", none), /style\.opacity/);
  assert.throws(() => evaluate("transparent", none), /style\.opacity/);
  assert.throws(() => evaluate("rgb(1, 2)", none), /rgb\(\) expects 3 arguments/);
  assert.throws(() => evaluate("foo(1)", none), /unknown function "foo"/);
  assert.throws(() => evaluate("notAColor", none), /unknown name "notAColor"/);
  const fromVar = evaluate("lighten(${c}, 0)", withVars({ c: "#00ff00" }));
  assert.equal(fromVar && typeof fromVar === "object" && fromVar.type === "color" && fromVar.hex, "#00ff00");
});

test("contrast keeps a passing foreground and otherwise moves lightness", () => {
  const hex = (expr: string) => {
    const value = evaluate(expr, none);
    assert.ok(value && typeof value === "object" && value.type === "color");
    return value && typeof value === "object" && value.type === "color" ? value.hex : "";
  };
  assert.ok(contrastRatio("#ffffff", "#000000") >= 21 - 0.01);
  assert.ok(contrastRatio("#ffffff", "#767676") >= 4.5);
  assert.ok(contrastRatio("#ffffff", "#777777") < 4.5);
  assert.ok(contrastRatio("#ffffff", "#777777") >= 3);
  assert.ok(contrastRatio("#ffffff", "#949494") >= 3);
  assert.ok(contrastRatio("#ffffff", "#949494") < 4.5);
  assert.equal(hex("contrast(#ffffff, #000000)"), "#000000");
  assert.equal(hex("contrast(#000000, #ffffff)"), "#ffffff");
  assert.equal(hex("contrast(#ffffff, #767676)"), "#767676");
  assert.equal(hex("contrast(#ffffff, #777777, true)"), "#777777");
  assert.equal(hex("contrast(#ffffff, #949494, true)"), "#949494");
  assert.equal(hex("contrast(#ffffff, #949494, 1)"), "#949494");
  const adjusted = hex("contrast(#ffffff, #777777)");
  assert.notEqual(adjusted, "#777777");
  assert.ok(contrastRatio("#ffffff", adjusted) >= 4.5);
  assert.equal(adjusted, "#757575");
  const largeOff = hex("contrast(#ffffff, #949494, false)");
  assert.notEqual(largeOff, "#949494");
  assert.ok(contrastRatio("#ffffff", largeOff) >= 4.5);
  const fromWhite = hex("contrast(#ffffff, #ffffff)");
  assert.equal(fromWhite, "#757575");
  assert.ok(contrastRatio("#ffffff", fromWhite) >= 4.5);
  const fromBlack = hex("contrast(#000000, #000000)");
  assert.notEqual(fromBlack, "#000000");
  assert.ok(contrastRatio("#000000", fromBlack) >= 4.5);
  assert.equal(hex("contrast(#ffffff, #777777, ${missing})"), "#757575");
  assert.equal(evaluate("contrast(${bg}, #000)", none), undefined);
});

test("expression length and nesting caps", () => {
  assert.equal(num(`1${" ".repeat(999)}`), 1);
  assert.throws(() => evaluate(`1${" ".repeat(1000)}`, none), /exceeds 1000 characters/);
  assert.equal(num(`${"(".repeat(32)}1${")".repeat(32)}`), 1);
  assert.throws(() => evaluate(`${"(".repeat(33)}1${")".repeat(33)}`, none), /nesting exceeds 32/);
  assert.throws(() => evaluate("   ", none), /empty calc expression/);
});
