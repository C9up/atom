/**
 * The number fast path of `Decimal`: a value of up to 15 digits is an integer
 * (`int`) over a power of ten (`scale`), both plain numbers, so an addition,
 * a product or a rounding is a few machine instructions and not a trip
 * through strings, BigInt or the native engine.
 *
 * Exactness is the rule of this file, not a goal. An operation answers only
 * when every intermediate is a safe integer (below 2^53, where a double holds
 * every integer exactly); in any other case it answers `false` and the caller
 * takes the unchanged checked path, so a value that does not fit is never
 * approximated.
 */

import type { RoundMode } from "./math.js";

/** 10^0 .. 10^22: the powers of ten a double holds exactly. */
const POW10: readonly number[] = [
	1, 1e1, 1e2, 1e3, 1e4, 1e5, 1e6, 1e7, 1e8, 1e9, 1e10, 1e11, 1e12, 1e13, 1e14,
	1e15, 1e16, 1e17, 1e18, 1e19, 1e20, 1e21, 1e22,
];

/** The most digits a scanned value may have, leading zeros included. */
const MAX_SCAN_DIGITS = 15;

/** Where the functions of this file leave their answers, so they allocate nothing. */
export const out = { int: 0, scale: 0 };

function pow10(exponent: number): number {
	return POW10[exponent] ?? Number.NaN;
}

/**
 * Read `-?digits(.digits)?` of at most 15 digits into `out`. Anything else,
 * a sign `+`, spaces, an exponent, `.5`, `5.`, a longer number, answers
 * `false` and is left to the checked parser, which also owns the errors.
 */
export function scan(text: string): boolean {
	const length = text.length;
	let i = 0;
	let negative = false;
	if (text.charCodeAt(0) === 45) {
		negative = true;
		i = 1;
	}
	let int = 0;
	let digits = 0;
	let c = 0;
	while (i < length) {
		c = text.charCodeAt(i);
		if (c < 48 || c > 57) break;
		int = int * 10 + (c - 48);
		digits++;
		i++;
	}
	if (digits === 0) return false;
	let scale = 0;
	if (i < length) {
		if (c !== 46) return false;
		i++;
		while (i < length) {
			c = text.charCodeAt(i);
			if (c < 48 || c > 57) return false;
			int = int * 10 + (c - 48);
			digits++;
			scale++;
			i++;
		}
		if (scale === 0) return false;
	}
	if (digits > MAX_SCAN_DIGITS) return false;
	out.int = negative ? -int + 0 : int;
	out.scale = scale;
	return true;
}

/** Drop the trailing zeros of `out`, so it is the canonical form of its value. */
export function strip(): void {
	let int = out.int + 0;
	let scale = out.scale;
	if (int === 0) {
		scale = 0;
	} else {
		while (scale > 0 && int % 10 === 0) {
			int /= 10;
			scale--;
		}
	}
	out.int = int;
	out.scale = scale;
}

/** `a` and `b` brought to one scale, left in `aligned`. */
export const aligned = { a: 0, b: 0, scale: 0 };

export function align(
	aInt: number,
	aScale: number,
	bInt: number,
	bScale: number,
): boolean {
	if (aScale === bScale) {
		aligned.a = aInt;
		aligned.b = bInt;
		aligned.scale = aScale;
		return true;
	}
	if (aScale < bScale) {
		const a = aInt * pow10(bScale - aScale);
		if (!Number.isSafeInteger(a)) return false;
		aligned.a = a;
		aligned.b = bInt;
		aligned.scale = bScale;
		return true;
	}
	const b = bInt * pow10(aScale - bScale);
	if (!Number.isSafeInteger(b)) return false;
	aligned.a = aInt;
	aligned.b = b;
	aligned.scale = aScale;
	return true;
}

/** `a + b` (or `a - b`) into `out`, not yet stripped. */
export function add(
	aInt: number,
	aScale: number,
	bInt: number,
	bScale: number,
	subtract: boolean,
): boolean {
	if (!align(aInt, aScale, bInt, bScale)) return false;
	const sum = subtract ? aligned.a - aligned.b : aligned.a + aligned.b;
	if (!Number.isSafeInteger(sum)) return false;
	out.int = sum;
	out.scale = aligned.scale;
	return true;
}

/** `a * b` into `out`, not yet stripped. */
export function multiply(
	aInt: number,
	aScale: number,
	bInt: number,
	bScale: number,
): boolean {
	const product = aInt * bInt;
	const scale = aScale + bScale;
	if (!Number.isSafeInteger(product) || scale > 30) return false;
	out.int = product;
	out.scale = scale;
	return true;
}

/** The sign of `a - b` into `out.int`. */
export function compare(
	aInt: number,
	aScale: number,
	bInt: number,
	bScale: number,
): boolean {
	if (!align(aInt, aScale, bInt, bScale)) return false;
	out.int = aligned.a < aligned.b ? -1 : aligned.a > aligned.b ? 1 : 0;
	return true;
}

/**
 * `int` at `scale` brought to `target` digits, rounded in `mode` exactly as
 * the BigInt rounding of `Decimal` does, into `out` (at scale `target`, not
 * stripped).
 */
export function rescale(
	int: number,
	scale: number,
	target: number,
	mode: RoundMode,
): boolean {
	if (target >= scale) {
		const raised = int * pow10(target - scale);
		if (!Number.isSafeInteger(raised)) return false;
		out.int = raised + 0;
		out.scale = target;
		return true;
	}
	const drop = scale - target;
	if (drop > 22) return false;
	const factor = pow10(drop);
	const r = int % factor;
	const q = (int - r) / factor;
	let rounded = q;
	if (r !== 0) {
		const absR = r < 0 ? -r : r;
		const sign = int < 0 ? -1 : 1;
		switch (mode) {
			case "trunc":
				break;
			case "floor":
				if (int < 0) rounded = q - 1;
				break;
			case "ceil":
				if (int > 0) rounded = q + 1;
				break;
			case "half-up":
				if (absR * 2 >= factor) rounded = q + sign;
				break;
			case "half-even": {
				const twice = absR * 2;
				if (twice > factor) {
					rounded = q + sign;
				} else if (twice === factor && (q < 0 ? -q : q) % 2 !== 0) {
					rounded = q + sign;
				}
				break;
			}
			default:
				return false;
		}
	}
	out.int = rounded + 0;
	out.scale = target;
	return true;
}

/** The digits of `int` at `scale`, with exactly `scale` fractional digits. */
export function fixed(int: number, scale: number): string {
	const negative = int < 0;
	const raw = String(negative ? -int : int).padStart(scale + 1, "0");
	if (scale === 0) return negative ? `-${raw}` : raw;
	const text = `${raw.slice(0, raw.length - scale)}.${raw.slice(raw.length - scale)}`;
	return negative ? `-${text}` : text;
}

/** The running total of a sum of terms, each at its own scale. */
export const total = { int: 0, scale: 0 };

export function resetTotal(): void {
	total.int = 0;
	total.scale = 0;
}

/** Add `int` at `scale` to `total`; `false` when it would leave safe integers. */
export function accumulate(int: number, scale: number): boolean {
	if (scale > total.scale) {
		const raised = total.int * pow10(scale - total.scale);
		if (!Number.isSafeInteger(raised)) return false;
		total.int = raised;
		total.scale = scale;
	} else if (scale < total.scale) {
		int *= pow10(total.scale - scale);
		if (!Number.isSafeInteger(int)) return false;
	}
	const sum = total.int + int;
	if (!Number.isSafeInteger(sum)) return false;
	total.int = sum;
	return true;
}
