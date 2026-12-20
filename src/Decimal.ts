import {
	defaultMaxScale,
	defaultPrecision,
	defaultQuantizeMode,
	defaultRoundMode,
	smallDecimalsAllowed,
} from "./context.js";
import { fromEngine } from "./engineErrors.js";
import {
	E_ATOM_INTERNAL,
	E_ATOM_INVALID_DECIMAL,
	E_ATOM_INVALID_EXPONENT,
	E_ATOM_INVALID_INPUT,
	E_ATOM_INVALID_INTEGER,
	E_ATOM_INVALID_RANGE,
	E_ATOM_INVALID_RATIOS,
	E_ATOM_INVALID_ROUNDING_MODE,
	E_ATOM_INVALID_SCALE,
	E_ATOM_INVALID_STEP,
	E_ATOM_LENGTH_MISMATCH,
	E_ATOM_PRECISION_LOSS,
	E_ATOM_UNSAFE_INTEGER,
} from "./errors.js";
import {
	addTs,
	assertExponentFits,
	assertIntegerDigits,
	assertPowerFits,
	assertRoundMode,
	cmpTs,
	divTs,
	dotTs,
	formatDecimal,
	MAX_SCALE,
	modTs,
	mulTs,
	parseDecimal,
	pow10BigInt,
	powTs,
	type RoundMode,
	roundRationalToInt,
	roundSqrtInt,
	sqrtTs,
	subTs,
	sumTs,
} from "./math.js";
import { tryNativeAtom } from "./native.js";
import * as fast from "./small.js";

export type DecimalInput = string | number | bigint | Decimal;
export type { RoundMode };

export interface DecimalScaled {
	value: bigint;
	scale: number;
}

/**
 * How a quotient is brought to `precision` digits: rounded once from the exact
 * value, in `mode` — the context's `roundMode` when omitted, `half-up` unless
 * configured otherwise.
 */
export interface DivOptions {
	precision?: number;
	mode?: RoundMode;
}

/** A negative exponent divides, so it takes a division's options. */
export interface PowOptions {
	precision?: number;
	mode?: RoundMode;
}

export interface SqrtOptions {
	precision?: number;
	mode?: RoundMode;
}

export interface BetweenOptions {
	inclusive?: boolean;
}

/**
 * `quantize` takes a rounding mode and nothing else.
 *
 * It used to accept a `precision` too, which it validated and then ignored:
 * `quantize('0.01', { precision: 4 })` answered `1.23`, the same as without it.
 * There is nothing the option could have meant — the result's scale comes from
 * the step, which is the whole point of quantizing to one.
 */
export interface QuantizeOptions {
	mode?: RoundMode;
}

export interface MedianOptions {
	precision?: number;
	mode?: RoundMode;
}

export interface StddevOptions {
	sample?: boolean;
	precision?: number;
	mode?: RoundMode;
}

export interface ToMinorUnitsOptions {
	exact?: boolean;
	mode?: RoundMode;
}

export type DecimalSafeParseResult =
	| { success: true; value: Decimal }
	| { success: false; error: Error };

export { MAX_SCALE };
/** The largest exponent, either sign, that {@link Decimal.pow} takes. */
export const MAX_EXPONENT_ABS = 100_000;

/**
 * The hand-over from {@link fromSmall} to the constructor. A class cannot be
 * built from outside with private fields already set, and a value computed on
 * the number fast path has no text to parse, so the constructor reads it from
 * here instead.
 */
let pending = false;
let pendingInt = 0;
let pendingScale = 0;
let pendingHint = 0;

/** The right-hand operand of the operation in flight, as read by `Decimal.#operand`. */
const operand = { int: 0, scale: 0 };

export class Decimal {
	/**
	 * The canonical text: set when the value came as text, made on demand from
	 * `#int` and `#scale` when it was computed on the number fast path.
	 */
	#text: string | undefined;
	/** The value as `#int / 10^#scale`, canonical (no trailing zero), when `#fast`. */
	#int = 0;
	#scale = 0;
	#fast = false;
	#scaleHint: number;

	constructor(value: DecimalInput, scaleHint?: number) {
		if (pending) {
			pending = false;
			this.#int = pendingInt;
			this.#scale = pendingScale;
			this.#fast = true;
			this.#scaleHint = pendingHint;
			return;
		}
		if (value instanceof Decimal) {
			this.#text = value.#text;
			this.#int = value.#int;
			this.#scale = value.#scale;
			this.#fast = value.#fast;
			this.#scaleHint = scaleHint ?? value.#scaleHint;
			assertScale(this.#scaleHint);
			return;
		}
		if (
			typeof value === "string" &&
			smallDecimalsAllowed() &&
			fast.scan(value)
		) {
			this.#scaleHint = scaleHint ?? fast.out.scale;
			assertScale(this.#scaleHint);
			fast.strip();
			this.#int = fast.out.int;
			this.#scale = fast.out.scale;
			this.#fast = true;
			return;
		}
		this.#text = normalizeInput(value);
		this.#scaleHint = scaleHint ?? inferInputScale(value, this.#text);
		assertScale(this.#scaleHint);
	}

	get #value(): string {
		if (this.#text === undefined) {
			this.#text = formatDecimal(BigInt(this.#int), this.#scale);
		}
		return this.#text;
	}

	/**
	 * Read `value` into `operand` when it is on the number fast path, which
	 * is when the bounds in force allow it and it is a text of at most 15
	 * digits or a value that is already one. Anything else is left to the
	 * checked path, which owns the errors.
	 */
	static #operand(value: DecimalInput): boolean {
		if (value instanceof Decimal) {
			if (!value.#fast) return false;
			operand.int = value.#int;
			operand.scale = value.#scale;
			return true;
		}
		if (typeof value !== "string" || !fast.scan(value)) return false;
		operand.int = fast.out.int;
		operand.scale = fast.out.scale;
		return true;
	}

	static from(value: DecimalInput): Decimal {
		return new Decimal(value);
	}

	static parse(value: DecimalInput): Decimal {
		return new Decimal(value);
	}

	static tryParse(value: unknown): Decimal | null {
		const parsed = Decimal.safeParse(value);
		return parsed.success ? parsed.value : null;
	}

	static safeParse(value: unknown): DecimalSafeParseResult {
		try {
			if (!isDecimalInput(value)) {
				throw new E_ATOM_INVALID_INPUT([
					`Invalid decimal input type: ${typeof value}`,
				]);
			}
			return { success: true, value: new Decimal(value) };
		} catch (error) {
			return {
				success: false,
				error:
					error instanceof Error
						? error
						: new E_ATOM_INTERNAL([String(error)], { cause: error }),
			};
		}
	}

	static isDecimal(value: unknown): value is Decimal {
		return value instanceof Decimal;
	}

	/**
	 * Add a whole batch in ONE crossing of the native boundary.
	 *
	 * **This exists for the crossing, not for the arithmetic.** Parsing and
	 * adding a decimal is cheap; doing it from JavaScript one pair at a time is
	 * not, because every call serialises both operands to strings, crosses into
	 * Rust and comes back with a third. Folding `plus` over a hundred thousand
	 * values pays that toll a hundred thousand times for work the engine does
	 * in one pass — measured at roughly a microsecond per operation, which is
	 * where a multi-year portfolio rebuild spends almost all of its time.
	 *
	 * Exactly equal to folding {@link plus} over the same values, by
	 * construction and by test: decimal addition is exact and associative, and
	 * every value is raised to the common scale rather than rounded to it.
	 *
	 * An empty batch is zero — the additive identity, and the only answer that
	 * keeps `sum(a) + sum(b) === sum([...a, ...b])` true when one side is
	 * empty.
	 */
	static sum(values: Iterable<DecimalInput>): Decimal {
		const items = [...values];
		if (smallDecimalsAllowed()) {
			fast.resetTotal();
			let fits = true;
			for (let i = 0; i < items.length; i++) {
				const item = items[i];
				if (
					item === undefined ||
					!Decimal.#operand(item) ||
					!fast.accumulate(operand.int, operand.scale)
				) {
					fits = false;
					break;
				}
			}
			if (fits) return fromTotal();
		}
		const parts = items.map(normalizeInput);
		const native = tryNativeAtom();
		return new Decimal(
			native ? fromEngine(() => native.sum(parts)) : sumTs(parts),
		);
	}

	/**
	 * The sum of pairwise products — `Σ aᵢ·bᵢ` — in one crossing.
	 *
	 * The shape of every valuation in this ecosystem: a quantity times a price,
	 * added up. Two crossings per position become one for the whole book.
	 *
	 * Throws on mismatched lengths rather than stopping at the shorter list: a
	 * quantity list and a price list of different lengths is a caller's bug,
	 * and valuing the first n positions would return a plausible figure for a
	 * portfolio nobody holds.
	 */
	static dot(a: Iterable<DecimalInput>, b: Iterable<DecimalInput>): Decimal {
		const leftItems = [...a];
		const rightItems = [...b];
		if (leftItems.length === rightItems.length && smallDecimalsAllowed()) {
			fast.resetTotal();
			let fits = true;
			for (let i = 0; i < leftItems.length; i++) {
				const l = leftItems[i];
				const r = rightItems[i];
				if (l === undefined || r === undefined || !Decimal.#operand(l)) {
					fits = false;
					break;
				}
				const lInt = operand.int;
				const lScale = operand.scale;
				if (
					!Decimal.#operand(r) ||
					!fast.multiply(lInt, lScale, operand.int, operand.scale) ||
					!fast.accumulate(fast.out.int, fast.out.scale)
				) {
					fits = false;
					break;
				}
			}
			if (fits) return fromTotal();
		}
		const left = leftItems.map(normalizeInput);
		const right = rightItems.map(normalizeInput);
		if (left.length !== right.length) {
			throw new E_ATOM_LENGTH_MISMATCH([left.length, right.length]);
		}
		const native = tryNativeAtom();
		return new Decimal(
			native ? fromEngine(() => native.dot(left, right)) : dotTs(left, right),
		);
	}

	static zero(): Decimal {
		return new Decimal("0");
	}

	static one(): Decimal {
		return new Decimal("1");
	}

	static fromMinorUnits(
		value: string | number | bigint,
		scale: number,
	): Decimal {
		assertScale(scale);
		const minor = parseIntegerInput(value);
		return fromIntScale(minor, scale);
	}

	static parseLocale(
		value: string,
		localesOrRosetta?: Intl.LocalesArgument | RosettaLike,
	): Decimal {
		if (isRosettaLike(localesOrRosetta)) {
			return new Decimal(
				normalizeLocalized(value, shapeFromRosetta(localesOrRosetta)),
			);
		}
		return new Decimal(
			normalizeLocalized(value, shapeFromIntl(localesOrRosetta)),
		);
	}

	plus(other: DecimalInput): Decimal {
		if (
			this.#fast &&
			smallDecimalsAllowed() &&
			Decimal.#operand(other) &&
			fast.add(this.#int, this.#scale, operand.int, operand.scale, false)
		) {
			return fromOut();
		}
		const b = normalizeInput(other);
		const native = tryNativeAtom();
		const result = native
			? fromEngine(() => native.add(this.#value, b))
			: addTs(this.#value, b);
		return new Decimal(result);
	}

	minus(other: DecimalInput): Decimal {
		if (
			this.#fast &&
			smallDecimalsAllowed() &&
			Decimal.#operand(other) &&
			fast.add(this.#int, this.#scale, operand.int, operand.scale, true)
		) {
			return fromOut();
		}
		const b = normalizeInput(other);
		const native = tryNativeAtom();
		const result = native
			? fromEngine(() => native.sub(this.#value, b))
			: subTs(this.#value, b);
		return new Decimal(result);
	}

	times(other: DecimalInput): Decimal {
		if (
			this.#fast &&
			smallDecimalsAllowed() &&
			Decimal.#operand(other) &&
			fast.multiply(this.#int, this.#scale, operand.int, operand.scale)
		) {
			return fromOut();
		}
		const b = normalizeInput(other);
		const native = tryNativeAtom();
		const result = native
			? fromEngine(() => native.mul(this.#value, b))
			: mulTs(this.#value, b);
		return new Decimal(result);
	}

	div(other: DecimalInput, options: DivOptions = {}): Decimal {
		const b = normalizeInput(other);
		const precision = options.precision ?? defaultPrecision();
		assertScale(precision);
		const mode = assertRoundMode(options.mode ?? defaultRoundMode());
		const native = tryNativeAtom();
		const result = native
			? fromEngine(() => native.div(this.#value, b, precision, mode))
			: divTs(this.#value, b, precision, mode);
		return new Decimal(result);
	}

	mod(other: DecimalInput): Decimal {
		const b = normalizeInput(other);
		const native = tryNativeAtom();
		const result = native
			? fromEngine(() => native.rem(this.#value, b))
			: modTs(this.#value, b);
		return new Decimal(result);
	}

	pow(exp: number, options: PowOptions = {}): Decimal {
		assertExponent(exp);
		const precision = options.precision ?? defaultPrecision();
		assertScale(precision);
		const mode = assertRoundMode(options.mode ?? defaultRoundMode());
		assertPowerFits(parseDecimal(this.#value), exp);
		const native = tryNativeAtom();
		const result = native
			? fromEngine(() => native.pow(this.#value, exp, precision, mode))
			: powTs(this.#value, exp, precision, mode);
		return new Decimal(result);
	}

	sqrt(options: SqrtOptions = {}): Decimal {
		const precision = options.precision ?? defaultPrecision();
		const mode = assertRoundMode(options.mode ?? defaultRoundMode());
		assertScale(precision);
		if (mode === "trunc") {
			return fromIntScale(this.#sqrtTruncInt(precision), precision);
		}
		const truncated = this.#sqrtTruncInt(precision);
		const rounded = roundSqrtInt(this.#value, truncated, precision, mode);
		return fromIntScale(rounded, precision);
	}

	cmp(other: DecimalInput): -1 | 0 | 1 {
		if (
			this.#fast &&
			smallDecimalsAllowed() &&
			Decimal.#operand(other) &&
			fast.compare(this.#int, this.#scale, operand.int, operand.scale)
		) {
			const sign = fast.out.int;
			if (sign < 0) return -1;
			if (sign > 0) return 1;
			return 0;
		}
		const b = normalizeInput(other);
		const native = tryNativeAtom();
		const result = native
			? fromEngine(() => native.cmp(this.#value, b))
			: cmpTs(this.#value, b);
		if (result < 0) return -1;
		if (result > 0) return 1;
		return 0;
	}

	eq(other: DecimalInput): boolean {
		return this.cmp(other) === 0;
	}

	lt(other: DecimalInput): boolean {
		return this.cmp(other) < 0;
	}

	lte(other: DecimalInput): boolean {
		return this.cmp(other) <= 0;
	}

	gt(other: DecimalInput): boolean {
		return this.cmp(other) > 0;
	}

	gte(other: DecimalInput): boolean {
		return this.cmp(other) >= 0;
	}

	min(other: DecimalInput): Decimal {
		return this.lte(other) ? this : new Decimal(other);
	}

	max(other: DecimalInput): Decimal {
		return this.gte(other) ? this : new Decimal(other);
	}

	clamp(min: DecimalInput, max: DecimalInput): Decimal {
		const minValue = new Decimal(min);
		const maxValue = new Decimal(max);
		if (minValue.gt(maxValue)) {
			throw new E_ATOM_INVALID_RANGE(["clamp"]);
		}
		if (this.lt(minValue)) return minValue;
		if (this.gt(maxValue)) return maxValue;
		return this;
	}

	between(
		min: DecimalInput,
		max: DecimalInput,
		options: BetweenOptions = {},
	): boolean {
		const { inclusive = true } = options;
		const minValue = new Decimal(min);
		const maxValue = new Decimal(max);
		if (minValue.gt(maxValue)) {
			throw new E_ATOM_INVALID_RANGE(["between"]);
		}
		if (inclusive) {
			return this.gte(minValue) && this.lte(maxValue);
		}
		return this.gt(minValue) && this.lt(maxValue);
	}

	abs(): Decimal {
		return this.isNegative() ? this.neg() : this;
	}

	neg(): Decimal {
		if (this.#fast) {
			return this.#int === 0
				? this
				: fromSmall(-this.#int, this.#scale, this.#scale);
		}
		return this.isZero()
			? this
			: new Decimal(
					this.#value.startsWith("-")
						? this.#value.slice(1)
						: `-${this.#value}`,
				);
	}

	isZero(): boolean {
		if (this.#fast) return this.#int === 0;
		return this.#value === "0";
	}

	isPositive(): boolean {
		if (this.#fast) return this.#int > 0;
		return this.#value !== "0" && !this.#value.startsWith("-");
	}

	isNegative(): boolean {
		if (this.#fast) return this.#int < 0;
		return this.#value.startsWith("-");
	}

	isInteger(): boolean {
		return parseDecimal(this.#value).scale === 0;
	}

	trunc(scale = 0): Decimal {
		return this.toScale(scale, "trunc");
	}

	floor(scale = 0): Decimal {
		return this.toScale(scale, "floor");
	}

	ceil(scale = 0): Decimal {
		return this.toScale(scale, "ceil");
	}

	/** {@link toScale}, under the name big.js gives it. */
	round(scale = 0, mode?: RoundMode): Decimal {
		return this.toScale(scale, mode);
	}

	/**
	 * Snap the value to the nearest multiple of `step`. Useful for rounding
	 * prices to the nearest cent (`.quantize('0.01')`), the nearest 5-cent
	 * increment, or any custom unit. The default rounding mode is `'half-up'`;
	 * pass `{ mode: 'half-even' }` for banker's rounding.
	 *
	 *     new Decimal('1.234').quantize('0.01')  // → Decimal('1.23')
	 *     new Decimal('1.025').quantize('0.05')  // → Decimal('1.05')
	 */
	quantize(step: DecimalInput, options: QuantizeOptions = {}): Decimal {
		const mode = assertRoundMode(options.mode ?? defaultQuantizeMode());
		const stepValue = new Decimal(step);
		if (!stepValue.gt(0)) {
			throw new E_ATOM_INVALID_STEP();
		}
		const thisParts = parseDecimal(this.#value);
		const stepParts = parseDecimal(stepValue.#value);
		const numerator = thisParts.int * pow10BigInt(stepParts.scale);
		const denominator = stepParts.int * pow10BigInt(thisParts.scale);
		const units = fromIntScale(
			roundRationalToInt(numerator, denominator, mode),
			0,
		);
		return units.times(stepValue);
	}

	/**
	 * The value at `scale` digits, rounded in `mode` — the context's
	 * `roundMode` when omitted, `half-up` unless configured otherwise, as
	 * big.js rounds with `Big.RM`. `trunc`, `floor` and `ceil` name the
	 * directed modes.
	 */
	toScale(scale = 0, mode?: RoundMode): Decimal {
		assertScale(scale);
		const rounding = assertRoundMode(mode ?? defaultRoundMode());
		if (
			this.#fast &&
			smallDecimalsAllowed() &&
			fast.rescale(this.#int, this.#scale, scale, rounding)
		) {
			return fromOut(scale);
		}
		const parsed = parseDecimal(this.#value);
		return fromIntScale(
			roundIntScale(parsed.int, parsed.scale, scale, rounding),
			scale,
		);
	}

	/**
	 * The value as text with exactly `scale` fractional digits, rounded as
	 * {@link toScale} rounds — half-up by default, like big.js, decimal.js and
	 * `Number.prototype.toFixed`, so `1.999` prints `2.00`.
	 */
	toFixed(scale: number, mode?: RoundMode): string {
		assertScale(scale);
		const rounding = assertRoundMode(mode ?? defaultRoundMode());
		if (
			this.#fast &&
			smallDecimalsAllowed() &&
			fast.rescale(this.#int, this.#scale, scale, rounding)
		) {
			return fast.fixed(fast.out.int, fast.out.scale);
		}
		const parsed = parseDecimal(this.#value);
		const roundedInt = roundIntScale(parsed.int, parsed.scale, scale, rounding);
		const negative = roundedInt < 0n;
		const raw = (negative ? -roundedInt : roundedInt)
			.toString()
			.padStart(scale + 1, "0");
		if (scale === 0) return negative ? `-${raw}` : raw;
		const whole = raw.slice(0, raw.length - scale);
		const frac = raw.slice(raw.length - scale);
		const out = `${whole}.${frac}`;
		return negative ? `-${out}` : out;
	}

	/**
	 * Convert to a minor-unit `bigint` representation — typically used for
	 * persisting prices to a database as integer cents (`scale: 2`).
	 *
	 * - `exact: true` (default) throws if the conversion would lose precision
	 *   (e.g. `'1.234'.toMinorUnits(2)` errors because `0.004` can't be
	 *   represented at scale 2 without rounding).
	 * - `exact: false` rounds using the requested `mode` (default `'trunc'`).
	 *
	 *     new Decimal('19.99').toMinorUnits(2)  // → 1999n
	 *     new Decimal('1.234').toMinorUnits(2, { exact: false })  // → 123n (truncated)
	 */
	toMinorUnits(scale: number, options: ToMinorUnitsOptions = {}): bigint {
		assertScale(scale);
		const exact = options.exact ?? true;
		// Checked before it is needed, like every other mode: rounding reads it
		// only when digits are dropped, so a typo would pass every exact value.
		const mode = assertRoundMode(options.mode ?? "trunc");
		const parsed = parseDecimal(this.#value);
		if (parsed.scale === scale) return parsed.int;
		if (parsed.scale < scale) {
			return parsed.int * pow10BigInt(scale - parsed.scale);
		}

		const drop = parsed.scale - scale;
		const factor = pow10BigInt(drop);
		const remainder = parsed.int % factor;
		if (exact && remainder !== 0n) {
			throw new E_ATOM_PRECISION_LOSS([this.#value, scale]);
		}
		return roundIntScale(parsed.int, parsed.scale, scale, mode);
	}

	/**
	 * Compute `this * rate / 100` — the percentage portion of the value.
	 *
	 *     new Decimal('200').percent('15')  // → Decimal('30')
	 */
	percent(rate: DecimalInput, options: DivOptions = {}): Decimal {
		return this.times(rate).div("100", options);
	}

	/**
	 * Add a percentage to the value: `this + (this * rate / 100)`. Handy for
	 * tax/markup calculations.
	 *
	 *     new Decimal('100').applyPercent('20')  // → Decimal('120')
	 */
	applyPercent(rate: DecimalInput, options: DivOptions = {}): Decimal {
		return this.plus(this.percent(rate, options));
	}

	/**
	 * Express this value as a percentage of `total`: `this / total * 100`.
	 *
	 *     new Decimal('30').percentageOf('200')  // → Decimal('15')
	 */
	percentageOf(total: DecimalInput, options: DivOptions = {}): Decimal {
		return this.div(total, options).times("100");
	}

	/**
	 * Distribute the value across N buckets according to integer ratios with
	 * **zero rounding loss**: the sum of the returned shares equals the
	 * original value exactly. Used for splitting money: `'10.00'.allocate([1, 1, 1])`
	 * returns `['3.34', '3.33', '3.33']`, not three `'3.33'` (which would
	 * lose a cent).
	 *
	 * The remainder pennies are distributed largest-remainder-first, with
	 * stable input order as the tiebreaker.
	 */
	allocate(ratios: Array<string | number | bigint>): Decimal[] {
		if (ratios.length === 0) {
			throw new E_ATOM_INVALID_RATIOS(["Allocate requires at least one ratio"]);
		}

		const normalized = ratios.map((ratio) => {
			const value = parseIntegerInput(ratio);
			if (value < 0n) {
				throw new E_ATOM_INVALID_RATIOS([
					`Allocate ratios must be >= 0, got ${ratio}`,
				]);
			}
			return value;
		});

		const ratioTotal = normalized.reduce((acc, value) => acc + value, 0n);
		if (ratioTotal <= 0n) {
			throw new E_ATOM_INVALID_RATIOS([
				"Allocate requires at least one positive ratio",
			]);
		}

		const parsed = this.toParts();
		const sign = parsed.value < 0n ? -1n : 1n;
		const total = parsed.value < 0n ? -parsed.value : parsed.value;

		const baseShares: bigint[] = [];
		const remainders: Array<{ index: number; remainder: bigint }> = [];
		let consumed = 0n;

		for (const [index, ratio] of normalized.entries()) {
			const weighted = total * ratio;
			const share = weighted / ratioTotal;
			const remainder = weighted % ratioTotal;
			baseShares.push(share);
			remainders.push({ index, remainder });
			consumed += share;
		}

		let left = total - consumed;
		remainders.sort((a, b) => {
			if (a.remainder > b.remainder) return -1;
			if (a.remainder < b.remainder) return 1;
			return a.index - b.index;
		});

		let pointer = 0;
		while (left > 0n) {
			// `remainders` has one entry per ratio and the pointer wraps inside
			// it, so both reads land; naming them is what says so.
			const target = remainders[pointer];
			if (target === undefined) break;
			const share = baseShares[target.index];
			if (share === undefined) break;
			baseShares[target.index] = share + 1n;
			left -= 1n;
			pointer++;
			if (pointer >= remainders.length) pointer = 0;
		}

		return baseShares.map((share) => fromIntScale(share * sign, parsed.scale));
	}

	toParts(): DecimalScaled {
		const parsed = parseDecimal(this.#value);
		if (this.#scaleHint <= parsed.scale) {
			return { value: parsed.int, scale: parsed.scale };
		}
		return {
			value: parsed.int * pow10BigInt(this.#scaleHint - parsed.scale),
			scale: this.#scaleHint,
		};
	}

	/**
	 * The canonical decimal — trailing zeros trimmed. `'001.2300'` prints
	 * `'1.23'`, and `'100.0000000000'` prints `'100'`.
	 *
	 * **The scale belongs to your domain, not to the value.** To persist or to
	 * allocate, pass the scale your column declares — `toFixed(10)`,
	 * `toScale(10)` — never the one the value happens to be carrying. A scale
	 * read back off a value is not a promise:
	 *
	 *     new Decimal('100.0000000000').toParts().scale        // 10
	 *     new Decimal('100.0000000000').plus('0').toParts()    // scale 0
	 *
	 * Arithmetic does not carry a declared scale, so anything that has been
	 * through `plus` or `times` has whatever scale its VALUE needs. That
	 * matters because `allocate()` splits at the scale it finds: the same
	 * amount divides into `33 + 67` or `33.3333333333 + 66.6666666667`
	 * depending on a property this method deliberately does not show you.
	 */
	toString(): string {
		return this.#value;
	}

	/** The canonical form — see {@link toString} on storing a scale. */
	toJSON(): string {
		return this.#value;
	}

	/**
	 * Convert to a JavaScript `number` — **lossy** for values with more than
	 * 15-16 significant digits. Use `toString()` / `toJSON()` for exact output.
	 * Provided for interop with APIs that expect a primitive number.
	 */
	toNumber(): number {
		return Number(this.#value);
	}

	#sqrtTruncInt(precision: number): bigint {
		const native = tryNativeAtom();
		const result = native
			? fromEngine(() => native.sqrt(this.#value, precision))
			: sqrtTs(this.#value, precision);
		const parsed = parseDecimal(result);
		return roundIntScale(parsed.int, parsed.scale, precision, "trunc");
	}

	/**
	 * Format the value as a localized string via `Intl.NumberFormat`.
	 *
	 * Unlike `toNumber()`, this path is **exact** — we route through the
	 * string-accepting overload of `Intl.NumberFormat.format` (ECMA-402
	 * stage-4, supported by every V8 since Node 20). A `Decimal` of
	 * `'9999999999999999.99'` formats correctly instead of rounding to
	 * `10000000000000000`, which is the whole reason Atom exists.
	 *
	 * For pure integers without a decimal point, we hand the value to
	 * `format` as a BigInt (which has been in the type system since ES2020).
	 * For fractional values, we use the runtime's string support via a
	 * typed extension interface — no `any` escape hatch.
	 */
	toLocale(
		localesOrRosetta?: Intl.LocalesArgument | RosettaLike,
		options?: Intl.NumberFormatOptions,
	): string {
		if (isRosettaLike(localesOrRosetta)) {
			return localesOrRosetta.formatNumberString(this.#value, options);
		}
		const formatter = stringFormatter(localesOrRosetta, options);
		if (this.isInteger()) {
			return formatter.format(BigInt(this.#value));
		}
		return formatter.format(this.#value);
	}
}

/**
 * Extension of the standard `Intl.NumberFormat` type to declare the
 * string-accepting overload. ECMA-402 specifies `format` as accepting
 * `number | bigint | string`; TypeScript's built-in lib only has
 * `number | bigint`. Declaring this locally keeps the public API free of
 * casts while remaining 100% runtime-compatible.
 */
interface StringFormatter extends Intl.NumberFormat {
	format(value: number | bigint | string): string;
}

/**
 * A formatter typed with that overload.
 *
 * A method parameter is compared bivariantly, so the constructed formatter
 * satisfies the wider signature on its own — the assertion that used to sit
 * here was claiming something the compiler could check.
 */
function stringFormatter(
	locales?: Intl.LocalesArgument,
	options?: Intl.NumberFormatOptions,
): StringFormatter {
	return new Intl.NumberFormat(locales, options);
}

function normalizeInput(value: DecimalInput): string {
	if (value instanceof Decimal) {
		return value.toString();
	}
	if (typeof value === "bigint") {
		assertIntegerDigits(value);
		return value.toString();
	}
	if (typeof value === "number") {
		if (!Number.isFinite(value)) {
			throw new E_ATOM_INVALID_DECIMAL([`Invalid decimal: ${value}`]);
		}
		return normalizeDecimalString(decimalStringFromNumber(value));
	}
	return normalizeDecimalString(value);
}

function isDecimalInput(value: unknown): value is DecimalInput {
	return (
		value instanceof Decimal ||
		typeof value === "string" ||
		typeof value === "number" ||
		typeof value === "bigint"
	);
}

function inferInputScale(
	value: string | number | bigint,
	normalized: string,
): number {
	if (typeof value === "bigint") return 0;
	if (typeof value === "number") {
		return parseDecimal(decimalStringFromNumber(value)).scale;
	}
	try {
		return parseDecimal(value).scale;
	} catch {
		return parseDecimal(normalized).scale;
	}
}

function decimalStringFromNumber(value: number): string {
	if (Number.isInteger(value) && !Number.isSafeInteger(value)) {
		throw new E_ATOM_UNSAFE_INTEGER([`Unsafe integer decimal input: ${value}`]);
	}
	const raw = String(value);
	if (!/[eE]/.test(raw)) return raw;

	const [coefficient, exponentRaw] = raw.toLowerCase().split("e");
	const exponent = Number(exponentRaw);
	if (coefficient === undefined || !Number.isInteger(exponent)) {
		throw new E_ATOM_INVALID_DECIMAL([`Invalid decimal: ${value}`]);
	}
	// The same bound as the string form, so a value parses or throws alike on
	// either side of a JSON boundary.
	assertExponentFits(exponent);
	const negative = coefficient.startsWith("-");
	const unsigned =
		negative || coefficient.startsWith("+")
			? coefficient.slice(1)
			: coefficient;
	const [wholeRaw = "", fracRaw = ""] = unsigned.split(".");
	const digits = `${wholeRaw}${fracRaw}`;
	const decimalIndex = wholeRaw.length + exponent;

	let expanded: string;
	if (decimalIndex <= 0) {
		expanded = `0.${"0".repeat(-decimalIndex)}${digits}`;
	} else if (decimalIndex >= digits.length) {
		expanded = `${digits}${"0".repeat(decimalIndex - digits.length)}`;
	} else {
		expanded = `${digits.slice(0, decimalIndex)}.${digits.slice(decimalIndex)}`;
	}
	return negative ? `-${expanded}` : expanded;
}

function normalizeDecimalString(input: string): string {
	const parsed = parseDecimal(input);
	return formatDecimal(parsed.int, parsed.scale);
}

function parseIntegerInput(value: string | number | bigint): bigint {
	if (typeof value === "bigint") {
		assertIntegerDigits(value);
		return value;
	}
	if (typeof value === "number") {
		if (!Number.isInteger(value)) {
			throw new E_ATOM_INVALID_INTEGER([value]);
		}
		if (!Number.isSafeInteger(value)) {
			throw new E_ATOM_UNSAFE_INTEGER([`Unsafe integer input: ${value}`]);
		}
		return BigInt(value);
	}
	const s = value.trim();
	if (!/^[+-]?\d+$/.test(s)) {
		throw new E_ATOM_INVALID_INTEGER([value]);
	}
	// The pattern leaves no fraction, so this only adds the digit bound.
	return parseDecimal(s).int;
}

/** A fast-path value, whose scale hint is `hint`. */
function fromSmall(int: number, scale: number, hint: number): Decimal {
	pending = true;
	pendingInt = int;
	pendingScale = scale;
	pendingHint = hint;
	return new Decimal("0");
}

/**
 * The result left in `fast.out`, in canonical form. Its scale hint is its own
 * scale, as for a value read back from the engine's text, unless `hint` says
 * which scale it was rounded to.
 */
function fromOut(hint?: number): Decimal {
	fast.strip();
	return fromSmall(fast.out.int, fast.out.scale, hint ?? fast.out.scale);
}

/** The running total of a `sum` or a `dot`. */
function fromTotal(): Decimal {
	fast.out.int = fast.total.int;
	fast.out.scale = fast.total.scale;
	return fromOut();
}

function fromIntScale(int: bigint, scale: number): Decimal {
	return new Decimal(formatDecimal(int, scale), scale);
}

function assertScale(scale: number): void {
	if (!Number.isInteger(scale) || scale < 0 || scale > defaultMaxScale()) {
		throw new E_ATOM_INVALID_SCALE([scale]);
	}
}

function assertExponent(exp: number): void {
	if (
		!Number.isInteger(exp) ||
		exp < -MAX_EXPONENT_ABS ||
		exp > MAX_EXPONENT_ABS
	) {
		throw new E_ATOM_INVALID_EXPONENT([exp]);
	}
}

function roundIntScale(
	int: bigint,
	sourceScale: number,
	targetScale: number,
	mode: RoundMode,
): bigint {
	if (targetScale >= sourceScale) {
		return int * pow10BigInt(targetScale - sourceScale);
	}

	const drop = sourceScale - targetScale;
	const factor = pow10BigInt(drop);
	const q = int / factor;
	const r = int % factor;
	if (r === 0n) return q;

	const absR = r < 0n ? -r : r;
	const sign = int < 0n ? -1n : 1n;

	switch (mode) {
		case "trunc":
			return q;
		case "floor":
			return int < 0n ? q - 1n : q;
		case "ceil":
			return int > 0n ? q + 1n : q;
		case "half-up":
			return absR * 2n >= factor ? q + sign : q;
		case "half-even": {
			const twice = absR * 2n;
			if (twice < factor) return q;
			if (twice > factor) return q + sign;
			const isEven = (q < 0n ? -q : q) % 2n === 0n;
			return isEven ? q : q + sign;
		}
		default:
			// Defensive guard — the TypeScript type system already restricts `mode`
			// to the `RoundMode` union, so this branch is unreachable under normal
			// usage. We throw instead of silently returning the truncated result
			// because a silent fallback would hide a bug: an upstream cast past the
			// type system (`as RoundMode`) would lose precision without any signal.
			throw new E_ATOM_INVALID_ROUNDING_MODE([String(mode)]);
	}
}

/**
 * Structural type matching `@c9up/rosetta`'s `Rosetta` and
 * `RosettaLocale` surfaces. Atom never imports the Rosetta
 * package directly — duck-typing keeps the integration optional
 * and avoids a hard cross-package dependency.
 */
export interface RosettaNumberFormatData {
	decimal: string;
	group: string;
	minus: string;
	plusSign: string;
}

export interface RosettaLike {
	getNumberFormatData(): RosettaNumberFormatData;
	formatNumberString(value: string, options?: Intl.NumberFormatOptions): string;
}

function isRosettaLike(arg: unknown): arg is RosettaLike {
	return (
		typeof arg === "object" &&
		arg !== null &&
		"getNumberFormatData" in arg &&
		typeof arg.getNumberFormatData === "function" &&
		"formatNumberString" in arg &&
		typeof arg.formatNumberString === "function"
	);
}

/**
 * Everything reading one locale's numbers takes.
 *
 * There is one normalizer, and both ways of naming a locale build one of
 * these for it. Written as two normalizers, the Rosetta one carried a subset
 * of the rules: it substituted the separators but never mapped the locale's
 * digits and validated grouping against the 3-3 of en-US whatever the locale
 * actually grouped by. `parseLocale('١٬٢٣٤٫٥٦', 'ar-EG')` and
 * `parseLocale('١٬٢٣٤٫٥٦', rosetta)` therefore disagreed about the same locale
 * — the second refused it — and so did every Indic locale, whose 3-2 grouping
 * only the first one asked about.
 */
interface LocaleNumberShape {
	decimal: string;
	group: string;
	minus: string;
	plusSign: string;
	/** The locale's digits, mapped back to ASCII. Empty when they are ASCII. */
	digits: ReadonlyMap<string, string>;
	grouping: GroupingSpec;
}

interface GroupingSpec {
	primary: number;
	secondary: number;
}

/** Format a decimal string the way one locale writes it. */
type FormatNumber = (
	value: string,
	options?: Intl.NumberFormatOptions,
) => string;

function shapeFromIntl(locales?: Intl.LocalesArgument): LocaleNumberShape {
	const format: FormatNumber = (value, options) =>
		stringFormatter(locales, options).format(value);
	const parts = new Intl.NumberFormat(locales).formatToParts(-12345.6);
	const signed = new Intl.NumberFormat(locales, {
		signDisplay: "always",
	}).formatToParts(1);
	const group = parts.find((part) => part.type === "group")?.value ?? ",";
	const digits = digitsOf(format);
	return {
		decimal: parts.find((part) => part.type === "decimal")?.value ?? ".",
		group,
		minus: parts.find((part) => part.type === "minusSign")?.value ?? "-",
		plusSign: signed.find((part) => part.type === "plusSign")?.value ?? "+",
		digits,
		grouping: groupingOf(format, group, digits),
	};
}

/**
 * The same shape, read off a Rosetta.
 *
 * `getNumberFormatData` names the separators; the digits and the grouping come
 * out of `formatNumberString`, which the same interface already declares — so
 * the Rosetta path honours its fallback chain for all four without asking the
 * caller for a locale tag it deliberately does not take.
 */
function shapeFromRosetta(rosetta: RosettaLike): LocaleNumberShape {
	const format: FormatNumber = (value, options) =>
		rosetta.formatNumberString(value, options);
	const raw = rosetta.getNumberFormatData();
	// A malformed `RosettaLike` returning empty separators would build regexes
	// matching every position. Fall back to ASCII rather than corrupt the input.
	const group = raw.group || ",";
	const digits = digitsOf(format);
	return {
		decimal: raw.decimal || ".",
		group,
		minus: raw.minus || "-",
		plusSign: raw.plusSign || "+",
		digits,
		grouping: groupingOf(format, group, digits),
	};
}

/**
 * The locale's ten digits, read off the formatter rather than a table.
 *
 * One call names all ten in a known order, so a numbering system whose code
 * points are not contiguous — or one the runtime added after this was written
 * — needs nothing here.
 */
function digitsOf(format: FormatNumber): ReadonlyMap<string, string> {
	const map = new Map<string, string>();
	let formatted: string;
	try {
		formatted = format("9876543210", { useGrouping: false });
	} catch {
		return map;
	}
	let value = 9;
	for (const char of formatted) {
		if (!map.has(char) && value >= 0) {
			map.set(char, String(value));
			value--;
		}
	}
	return map;
}

/**
 * How wide the locale's groups are — 3-3 for `1,234,567`, 3-2 for the Indic
 * `12,34,567`. Measured on a number long enough to show both.
 */
function groupingOf(
	format: FormatNumber,
	group: string,
	digits: ReadonlyMap<string, string>,
): GroupingSpec {
	const fallback: GroupingSpec = { primary: 3, secondary: 3 };
	let formatted: string;
	try {
		formatted = format("1234567890123");
	} catch {
		return fallback;
	}
	const segments = toAsciiDigits(formatted, digits).split(group);
	if (segments.length < 2) return fallback;
	// Code points, not UTF-16 units: a digit outside the BMP counts once.
	const lengths = segments.map((segment) => [...segment].length);
	const primary = lengths.at(-1) ?? 3;
	const secondary = lengths.at(-2) ?? primary;
	return { primary, secondary };
}

function toAsciiDigits(
	input: string,
	digits: ReadonlyMap<string, string>,
): string {
	if (digits.size === 0) return input;
	let out = "";
	for (const char of input) {
		out += digits.get(char) ?? char;
	}
	return out;
}

function normalizeLocalized(input: string, shape: LocaleNumberShape): string {
	const trimmed = input.trim();
	if (!trimmed) {
		throw new E_ATOM_INVALID_DECIMAL([
			"Invalid localized decimal: empty string",
		]);
	}

	// Bidirectional marks are layout, not number: Intl writes one before the
	// minus sign in Arabic, Persian, Hebrew and Urdu, as a literal of its own.
	let normalized = toAsciiDigits(trimmed, shape.digits).replace(
		/[\u061C\u200E\u200F]/g,
		"",
	);
	// Whitespace inside the number is a group separator or a mistake. A locale
	// that groups with a space (U+0020, U+00A0 or U+202F — the one Intl writes
	// is rarely the one a keyboard types) has every kind brought to its own, so
	// the group sizes are checked below like any other separator's. Deleting
	// it instead accepted "1 23,45" as 123.45. Anywhere else it is refused.
	if (/^\s$/u.test(shape.group)) {
		normalized = normalized.replace(/\s/g, shape.group);
	} else if (/\s/.test(normalized)) {
		throw new E_ATOM_INVALID_DECIMAL([`Invalid localized decimal: ${input}`]);
	}
	if (shape.minus !== "-") {
		normalized = normalized.replace(
			new RegExp(escapeRegExp(shape.minus), "g"),
			"-",
		);
	}
	normalized = normalized.replace(/[−﹣－]/g, "-");
	// The locale's plus sign (e.g. U+FF0B `＋`, U+FB29 `﬩`) becomes ASCII so the
	// strict validator below accepts it.
	if (shape.plusSign !== "+") {
		normalized = normalized.replace(
			new RegExp(escapeRegExp(shape.plusSign), "g"),
			"+",
		);
	}

	if (/^\(.*\)$/.test(normalized)) {
		normalized = `-${normalized.slice(1, -1)}`;
	}

	validateLocalizedSyntax(
		normalized,
		shape.group,
		shape.decimal,
		shape.grouping,
	);
	normalized = normalized.replace(
		new RegExp(escapeRegExp(shape.group), "g"),
		"",
	);
	normalized = normalized.replace(
		new RegExp(escapeRegExp(shape.decimal), "g"),
		".",
	);

	if (!/^[+-]?\d+(\.\d+)?$/.test(normalized)) {
		throw new E_ATOM_INVALID_DECIMAL([`Invalid localized decimal: ${input}`]);
	}
	return normalized;
}

function validateLocalizedSyntax(
	value: string,
	group: string,
	decimal: string,
	grouping: GroupingSpec = { primary: 3, secondary: 3 },
): void {
	const decimalParts = value.split(decimal);
	if (decimalParts.length > 2) {
		throw new E_ATOM_INVALID_DECIMAL([`Invalid localized decimal: ${value}`]);
	}
	let integer = decimalParts[0] ?? "";
	const fraction = decimalParts[1];
	if (integer.startsWith("+") || integer.startsWith("-")) {
		integer = integer.slice(1);
	}
	if (!integer) {
		throw new E_ATOM_INVALID_DECIMAL([`Invalid localized decimal: ${value}`]);
	}
	if (fraction !== undefined && !/^\d+$/.test(fraction)) {
		throw new E_ATOM_INVALID_DECIMAL([`Invalid localized decimal: ${value}`]);
	}
	if (!integer.includes(group)) {
		if (!/^\d+$/.test(integer)) {
			throw new E_ATOM_INVALID_DECIMAL([`Invalid localized decimal: ${value}`]);
		}
		return;
	}
	const groups = integer.split(group);
	if (groups.some((part) => !/^\d+$/.test(part))) {
		throw new E_ATOM_INVALID_DECIMAL([`Invalid localized decimal: ${value}`]);
	}
	for (let i = groups.length - 1, distance = 0; i >= 0; i--, distance++) {
		const size = distance === 0 ? grouping.primary : grouping.secondary;
		const group = groups[i];
		if (group === undefined)
			throw new E_ATOM_INVALID_DECIMAL([`Invalid localized decimal: ${value}`]);
		if (i === 0) {
			if (group.length < 1 || group.length > size) {
				throw new E_ATOM_INVALID_DECIMAL([
					`Invalid localized decimal: ${value}`,
				]);
			}
		} else if (group.length !== size) {
			throw new E_ATOM_INVALID_DECIMAL([`Invalid localized decimal: ${value}`]);
		}
	}
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
