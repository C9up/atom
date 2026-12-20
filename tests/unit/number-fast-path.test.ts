import { describe, expect, it } from "vitest";
import type { RoundMode } from "../../src/index.js";
import { Decimal, withAtomContext } from "../../src/index.js";

const MODES: RoundMode[] = ["trunc", "floor", "ceil", "half-up", "half-even"];

function rng(seed: number): () => number {
	let s = seed >>> 0;
	return () => {
		s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
		return s / 2 ** 32;
	};
}

const rand = rng(4242);
const between = (low: number, high: number): number =>
	low + Math.floor(rand() * (high - low + 1));

/** A random decimal text of up to `maxDigits` digits, sometimes signed, sometimes padded with zeros. */
function randomText(maxDigits: number): string {
	const digits = between(1, maxDigits);
	let body = "";
	for (let i = 0; i < digits; i++) {
		body += rand() < 0.25 ? "0" : String(between(0, 9));
	}
	const scale = between(0, Math.min(digits - 1, 9));
	const text =
		scale === 0
			? body
			: `${body.slice(0, digits - scale)}.${body.slice(digits - scale)}`;
	return rand() < 0.4 ? `-${text}` : text;
}

/**
 * The same calls with the bounds set below what the fast path needs, which
 * is how the checked BigInt path is reached on the same inputs.
 */
const checked = <T>(run: () => T): T =>
	withAtomContext({ maxScale: 20, precision: 18 }, run);

function observe(a: string, b: string, target: number, mode: RoundMode) {
	const x = new Decimal(a);
	const y = new Decimal(b);
	return {
		plus: x.plus(y).toString(),
		plusText: x.plus(b).toParts(),
		minus: x.minus(b).toString(),
		times: x.times(y).toString(),
		timesParts: x.times(b).toParts(),
		cmp: x.cmp(b),
		neg: [x.neg().toString(), x.neg().toParts()],
		signs: [x.isZero(), x.isPositive(), x.isNegative(), x.isInteger()],
		parts: x.toParts(),
		toScale: x.toScale(target, mode).toString(),
		toScaleParts: x.toScale(target, mode).toParts(),
		toFixed: x.toFixed(target, mode),
		round: x.times(y).round(target, mode).toString(),
	};
}

describe("number fast path", () => {
	it("answers exactly as the checked path for every operation and rounding mode", () => {
		for (let i = 0; i < 4000; i++) {
			const a = randomText(i % 3 === 0 ? 18 : 12);
			const b = randomText(i % 5 === 0 ? 18 : 12);
			const target = between(0, 12);
			const mode = MODES[i % MODES.length] ?? "half-up";
			const fastAnswer = observe(a, b, target, mode);
			const checkedAnswer = checked(() => observe(a, b, target, mode));
			expect(fastAnswer, `${a} ${b} ${target} ${mode}`).toEqual(checkedAnswer);
		}
	});

	it("sums and dots exactly as the checked path", () => {
		for (let i = 0; i < 300; i++) {
			const size = between(0, 40);
			const left = Array.from({ length: size }, () => randomText(11));
			const right = Array.from({ length: size }, () => randomText(7));
			const run = () => [
				Decimal.sum(left).toString(),
				Decimal.sum(left).toParts(),
				Decimal.dot(left, right).toString(),
				Decimal.dot(left, right).toParts(),
			];
			expect(run(), `${left} | ${right}`).toEqual(checked(run));
		}
	});

	it("falls back, exactly, where a value or an intermediate leaves 2^53", () => {
		const big = "999999999999999";
		expect(new Decimal(big).times(big).toString()).toBe(
			"999999999999998000000000000001",
		);
		expect(new Decimal(big).plus(big).times(big).toString()).toBe(
			"1999999999999996000000000000002",
		);
		expect(
			new Decimal("0.000000000000001").times("0.000000000000001").toString(),
		).toBe("0.000000000000000000000000000001");
		expect(
			new Decimal("0.000000000000001").times("0.0000000000001").toString(),
		).toBe("0.0000000000000000000000000001");
		expect(Decimal.sum([big, big, big]).toString()).toBe("2999999999999997");
		expect(Decimal.sum([big, "9007199254740993"]).toString()).toBe(
			"10007199254740992",
		);
	});

	it("keeps the bounds it was configured with", () => {
		withAtomContext({ maxScale: 2, precision: 2 }, () => {
			expect(() => new Decimal("1.234")).toThrow();
			expect(() => new Decimal("1.23").times("1.1")).toThrow();
		});
	});

	it("never yields a negative zero", () => {
		expect(new Decimal("0").times("-5").toString()).toBe("0");
		expect(new Decimal("-0.001").toScale(2, "trunc").toString()).toBe("0");
		expect(new Decimal("-0.001").toFixed(2, "trunc")).toBe("0.00");
		expect(Object.is(new Decimal("-0.00").toNumber(), 0)).toBe(true);
	});
});
