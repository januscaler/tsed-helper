import _ from 'lodash';
import { BadRequest } from '@tsed/exceptions';
import type { PrismaMapperEntityField } from './prismaMetaMapper.js';

const NUMERIC_TYPES = new Set(['Int', 'BigInt', 'Float', 'Decimal']);
const INTEGER_TYPES = new Set(['Int', 'BigInt']);
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

export function isNumericType(type: string): boolean {
	return NUMERIC_TYPES.has(type);
}

function isEnumType(fieldInfo: PrismaMapperEntityField): boolean {
	return (fieldInfo as any).kind === 'enum';
}

function isRelationField(fieldInfo: PrismaMapperEntityField): boolean {
	return (fieldInfo as any).kind === 'object';
}

/**
 * Schema facts a mapper cannot read off the field itself. `BaseService` fills it from the DMMF.
 * - `enumValues`: the allowed values when the field is an enum.
 * - `relatedKeyField` / `relatedKeyType`: the column a relation filter's values are matched on
 *   (the field the relation points at for a to-one, the related model's id for a to-many).
 */
export interface FilterContext {
	enumValues?: readonly string[];
	relatedKeyField?: string;
	relatedKeyType?: string;
}

function invalid(fieldName: string, message: string): never {
	throw new BadRequest(`Invalid filter on "${fieldName}": ${message}`);
}

function toNumber(value: any, fieldName: string, type: string): number {
	const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
	if (!Number.isFinite(n)) invalid(fieldName, `${JSON.stringify(value)} is not a number.`);
	if (INTEGER_TYPES.has(type) && !Number.isInteger(n)) invalid(fieldName, `${JSON.stringify(value)} is not a whole number.`);
	return n;
}

function toDate(value: any, fieldName: string): Date {
	const d = value instanceof Date ? value : typeof value === 'string' || typeof value === 'number' ? new Date(value) : new Date(NaN);
	if (Number.isNaN(d.getTime())) invalid(fieldName, `${JSON.stringify(value)} is not a date.`);
	return d;
}

function toBoolean(value: any, fieldName: string): boolean {
	if (value === true || value === 'true') return true;
	if (value === false || value === 'false') return false;
	return invalid(fieldName, `${JSON.stringify(value)} is not true or false.`);
}

function toEnum(value: any, fieldName: string, ctx?: FilterContext): string {
	const allowed = ctx?.enumValues;
	if (allowed && !allowed.includes(value)) {
		invalid(fieldName, `${JSON.stringify(value)} is not one of ${allowed.join(', ')}.`);
	}
	return value;
}

/** Coerce one operand to the field's type, or throw `BadRequest` instead of letting Prisma 500. */
export function coerceFilterOperand(value: any, fieldName: string, fieldInfo: PrismaMapperEntityField, ctx?: FilterContext): any {
	if (value === null || value === undefined) invalid(fieldName, 'a value is required for this mode.');
	if (isEnumType(fieldInfo)) return toEnum(value, fieldName, ctx);
	if (isNumericType(fieldInfo.type)) return toNumber(value, fieldName, fieldInfo.type);
	if (fieldInfo.type === 'DateTime') return toDate(value, fieldName);
	if (fieldInfo.type === 'Boolean') return toBoolean(value, fieldName);
	if (fieldInfo.type === 'String') {
		if (typeof value === 'object') invalid(fieldName, `${JSON.stringify(value)} is not text.`);
		return String(value);
	}
	return value;
}

function coerceRelationKey(value: any, fieldName: string, ctx?: FilterContext): any {
	if (value === null || value === undefined || typeof value === 'object') invalid(fieldName, `${JSON.stringify(value)} is not an id.`);
	const type = ctx?.relatedKeyType ?? 'Int';
	if (isNumericType(type)) return toNumber(value, fieldName, type);
	return String(value);
}

function dayRange(value: string): { gte: Date; lt: Date } {
	const start = new Date(value);
	const end = new Date(start);
	end.setUTCDate(start.getUTCDate() + 1);
	return { gte: start, lt: end };
}

/**
 * Relation filters. A to-many relation (`isList`) is matched with `some` / `none`; a to-one
 * relation with `is` / `isNot`. `some` on a to-one relation is not valid Prisma and was
 * an HTTP 500 for every to-one relation filter before 2.4.9.
 */
function relationMapper(mode: string) {
	return (out: Record<string, any>, value: any, fieldName: string, fieldInfo: PrismaMapperEntityField, _isRelation: boolean, ctx?: FilterContext) => {
		const key = ctx?.relatedKeyField ?? 'id';
		const toMany = fieldInfo.isList;
		if (mode === 'EM' || mode === 'NEM') {
			const wantEmpty = mode === 'EM';
			if (toMany) {
				_.set(out, fieldName, wantEmpty ? { none: {} } : { some: {} });
			} else if (fieldInfo.isRequired) {
				// A required relation is never empty: EM matches nothing, NEM matches everything.
				_.set(out, fieldName, wantEmpty ? { is: { [key]: { in: [] } } } : { is: {} });
			} else {
				_.set(out, fieldName, wantEmpty ? { is: null } : { isNot: null });
			}
			return;
		}
		if (mode !== 'EQ' && mode !== 'EX') invalid(fieldName, `mode ${mode} is not supported on a relation; use EQ, EX, EM or NEM.`);
		const ids = _.castArray(value).map((id) => coerceRelationKey(id, fieldName, ctx));
		const condition = { [key]: { in: ids } };
		if (mode === 'EQ') _.set(out, fieldName, toMany ? { some: condition } : { is: condition });
		else _.set(out, fieldName, toMany ? { none: condition } : { isNot: condition });
	};
}

/** Scalar empty / not-empty. A required column is never null, so EM matches nothing and NEM everything. */
function emptinessMapper(wantEmpty: boolean) {
	return (out: Record<string, any>, _value: any, fieldName: string, fieldInfo: PrismaMapperEntityField) => {
		if (fieldInfo.type === 'Json') invalid(fieldName, 'JSON columns cannot be filtered.');
		if (!fieldInfo.isRequired) {
			_.set(out, fieldName, wantEmpty ? null : { not: null });
			return;
		}
		if (!wantEmpty) return;
		_.set(out, fieldName, fieldInfo.type === 'Boolean' ? { equals: true, not: true } : { in: [] });
	};
}

function numericDateComparison(op: 'lt' | 'lte' | 'gt' | 'gte') {
	return (out: Record<string, any>, value: any, fieldName: string, fieldInfo: PrismaMapperEntityField) => {
		if (isNumericType(fieldInfo.type)) {
			_.set(out, `${fieldName}.${op}`, toNumber(value, fieldName, fieldInfo.type));
		}
		if (fieldInfo.type === 'DateTime') {
			_.set(out, `${fieldName}.${op}`, toDate(value, fieldName));
		}
	};
}

function eqMapper(out: Record<string, any>, value: any, fieldName: string, fieldInfo: PrismaMapperEntityField, isRelation: boolean, ctx?: FilterContext) {
	if (isRelationField(fieldInfo)) return relationMapper('EQ')(out, value, fieldName, fieldInfo, isRelation, ctx);
	if (fieldInfo.type === 'Json') invalid(fieldName, 'JSON columns cannot be filtered.');
	if (_.isArray(value)) {
		_.set(out, `${fieldName}.in`, value.map((v) => coerceFilterOperand(v, fieldName, fieldInfo, ctx)));
		return;
	}
	if (fieldInfo.type === 'DateTime' && typeof value === 'string' && DATE_ONLY.test(value)) {
		toDate(value, fieldName);
		const { gte, lt } = dayRange(value);
		_.set(out, `${fieldName}.gte`, gte);
		_.set(out, `${fieldName}.lt`, lt);
		return;
	}
	const operand = coerceFilterOperand(value, fieldName, fieldInfo, ctx);
	if (fieldInfo.type === 'String' && !isEnumType(fieldInfo)) {
		_.set(out, `${fieldName}.contains`, operand);
		_.set(out, `${fieldName}.mode`, 'insensitive');
		return;
	}
	_.set(out, `${fieldName}.equals`, operand);
}

function exMapper(out: Record<string, any>, value: any, fieldName: string, fieldInfo: PrismaMapperEntityField, isRelation: boolean, ctx?: FilterContext) {
	if (isRelationField(fieldInfo)) return relationMapper('EX')(out, value, fieldName, fieldInfo, isRelation, ctx);
	if (fieldInfo.type === 'Json') invalid(fieldName, 'JSON columns cannot be filtered.');
	if (_.isArray(value)) {
		_.set(out, `${fieldName}.not.in`, value.map((v) => coerceFilterOperand(v, fieldName, fieldInfo, ctx)));
		return;
	}
	if (fieldInfo.type === 'DateTime' && typeof value === 'string' && DATE_ONLY.test(value)) {
		toDate(value, fieldName);
		// Not `{ [field]: { not: { gte, lt } } }`: Prisma 7 negates each key of a `not` object
		// on its own (NOT >= start AND NOT < end), which matches no row at all. A where-level
		// `NOT` negates the whole range. It is a list so EX dates on several fields of one group stack.
		out.NOT = [...(out.NOT ?? []), { [fieldName]: dayRange(value) }];
		return;
	}
	const operand = coerceFilterOperand(value, fieldName, fieldInfo, ctx);
	if (fieldInfo.type === 'String' && !isEnumType(fieldInfo)) {
		// Prisma's `not` filter has no `mode`, so EX stays case-sensitive.
		_.set(out, `${fieldName}.not.contains`, operand);
		return;
	}
	_.set(out, `${fieldName}.not.equals`, operand);
}

function emMapper(out: Record<string, any>, value: any, fieldName: string, fieldInfo: PrismaMapperEntityField, isRelation: boolean, ctx?: FilterContext) {
	if (isRelationField(fieldInfo)) return relationMapper('EM')(out, value, fieldName, fieldInfo, isRelation, ctx);
	emptinessMapper(true)(out, value, fieldName, fieldInfo);
}

function nemMapper(out: Record<string, any>, value: any, fieldName: string, fieldInfo: PrismaMapperEntityField, isRelation: boolean, ctx?: FilterContext) {
	if (isRelationField(fieldInfo)) return relationMapper('NEM')(out, value, fieldName, fieldInfo, isRelation, ctx);
	emptinessMapper(false)(out, value, fieldName, fieldInfo);
}

function rgMapper(out: Record<string, any>, value: any, fieldName: string, fieldInfo: PrismaMapperEntityField) {
	if (!_.isArray(value)) return;
	const [start, end] = value;
	if (fieldInfo.type === 'DateTime') {
		const s = toDate(start, fieldName);
		const e = new Date(toDate(end, fieldName));
		e.setUTCDate(e.getUTCDate() + 1);
		_.set(out, `${fieldName}.gte`, s);
		_.set(out, `${fieldName}.lt`, e);
		return;
	}
	if (!isNumericType(fieldInfo.type)) invalid(fieldName, `range is only supported on numbers and dates, not ${fieldInfo.type}.`);
	_.set(out, `${fieldName}.gte`, toNumber(start, fieldName, fieldInfo.type));
	_.set(out, `${fieldName}.lte`, toNumber(end, fieldName, fieldInfo.type));
}

function comparisonMapper(op: 'lt' | 'lte' | 'gt' | 'gte') {
	const scalar = numericDateComparison(op);
	return (out: Record<string, any>, value: any, fieldName: string, fieldInfo: PrismaMapperEntityField) => {
		if (isRelationField(fieldInfo)) invalid(fieldName, `mode ${op.toUpperCase()} is not supported on a relation; use EQ, EX, EM or NEM.`);
		scalar(out, value, fieldName, fieldInfo);
	};
}

export type FilterMapper = (
	out: Record<string, any>,
	value: any,
	fieldName: string,
	fieldInfo: PrismaMapperEntityField,
	isRelation: boolean,
	ctx?: FilterContext,
) => void;

export const filterMappers: Record<string, FilterMapper> = {
	EQ: eqMapper,
	EX: exMapper,
	EM: emMapper,
	NEM: nemMapper,
	LT: comparisonMapper('lt'),
	LTE: comparisonMapper('lte'),
	GT: comparisonMapper('gt'),
	GTE: comparisonMapper('gte'),
	RG: rgMapper,
};
