import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BaseService } from '../dist/baseService.js';
import { PrismaMetaMapper } from '../dist/prismaMetaMapper.js';

const SCHEMA = fileURLToPath(new URL('./fixtures/relationFilters.prisma', import.meta.url));

/** A BaseService wired to the fixture schema, recording the `where` Prisma would receive. */
async function makeService(tsedModelName, prismaKey) {
	const calls = [];
	const repository = {
		aggregate: async () => ({ _count: { _all: 0 } }),
		findMany: async (args) => {
			calls.push(args);
			return [];
		}
	};
	const service = new BaseService(tsedModelName, { [prismaKey]: repository }, SCHEMA);
	await service.$onInit();
	return { service, calls };
}

async function whereFor(model, filters) {
	const { service, calls } = await makeService(`${model}Model`, model.charAt(0).toLowerCase() + model.slice(1));
	await service.getAll({ filters: [filters], fields: ['id'], orderBy: { id: 'desc' }, offset: 0, limit: 10 });
	assert.equal(calls.length, 1);
	return calls[0].where.OR?.[0] ?? {};
}

async function rejects(model, filters, pattern) {
	const { service, calls } = await makeService(`${model}Model`, model.charAt(0).toLowerCase() + model.slice(1));
	await assert.rejects(
		() => service.getAll({ filters: [filters], fields: ['id'], orderBy: { id: 'desc' }, offset: 0, limit: 10 }),
		(err) => {
			assert.equal(err.status, 400, `expected BadRequest, got ${err.status}: ${err.message}`);
			assert.match(err.message, pattern);
			return true;
		}
	);
	assert.equal(calls.length, 0, 'an invalid filter must never reach Prisma');
}

beforeEach(() => PrismaMetaMapper.invalidateCache());

// ── to-one relations: the 2026-12-05 production 500s ─────────────────────────

test('EQ on a required to-one relation uses `is`, not `some`', async () => {
	// The exact payload the admin SearchPage sends for the Currency select.
	const where = await whereFor('CreditAccount', { currency: { mode: 'EQ', value: [1, 2], isRelation: true } });
	assert.deepEqual(where, { currency: { is: { id: { in: [1, 2] } } } });
});

test('EX on a to-one relation uses `isNot`', async () => {
	const where = await whereFor('CreditAccount', { currency: { mode: 'EX', value: [3], isRelation: true } });
	assert.deepEqual(where, { currency: { isNot: { id: { in: [3] } } } });
});

test('optional to-one relation: EM is `is: null`, NEM is `isNot: null`', async () => {
	assert.deepEqual(await whereFor('Member', { country: { mode: 'EM', value: null, isRelation: true } }), { country: { is: null } });
	assert.deepEqual(await whereFor('Member', { country: { mode: 'NEM', value: null, isRelation: true } }), { country: { isNot: null } });
});

test('required to-one relation: EM matches nothing and NEM everything, without `is: null`', async () => {
	assert.deepEqual(await whereFor('CreditAccount', { currency: { mode: 'EM', value: null, isRelation: true } }), {
		currency: { is: { id: { in: [] } } }
	});
	assert.deepEqual(await whereFor('CreditAccount', { currency: { mode: 'NEM', value: null, isRelation: true } }), { currency: { is: {} } });
});

test('to-one relation matches on the referenced column when it is not the id', async () => {
	const where = await whereFor('Member', { currency: { mode: 'EQ', value: ['INR', 'USD'], isRelation: true } });
	assert.deepEqual(where, { currency: { is: { code: { in: ['INR', 'USD'] } } } });
});

test('a relation filter works without the isRelation flag and with a single id', async () => {
	const where = await whereFor('Member', { country: { mode: 'EQ', value: '7' } });
	assert.deepEqual(where, { country: { is: { id: { in: [7] } } } });
});

test('relation ids are coerced to the key type, and a non-numeric id is a 400', async () => {
	assert.deepEqual(await whereFor('CreditAccount', { currency: { mode: 'EQ', value: ['1', '2'], isRelation: true } }), {
		currency: { is: { id: { in: [1, 2] } } }
	});
	await rejects('CreditAccount', { currency: { mode: 'EQ', value: ['abc'], isRelation: true } }, /Invalid filter on "currency": "abc" is not a number/);
});

test('range modes on a relation are a 400, not a silent no-op or a 500', async () => {
	await rejects('CreditAccount', { currency: { mode: 'GT', value: 1 } }, /mode GT is not supported on a relation/);
});

// ── to-many relations keep working ──────────────────────────────────────────

test('to-many relation: EQ uses `some`, EX `none`', async () => {
	assert.deepEqual(await whereFor('Member', { roles: { mode: 'EQ', value: [1, 2], isRelation: true } }), {
		roles: { some: { id: { in: [1, 2] } } }
	});
	assert.deepEqual(await whereFor('Member', { roles: { mode: 'EX', value: [1], isRelation: true } }), {
		roles: { none: { id: { in: [1] } } }
	});
});

test('to-many relation: EM is `none: {}`, NEM is `some: {}`', async () => {
	assert.deepEqual(await whereFor('Member', { roles: { mode: 'EM', value: null, isRelation: true } }), { roles: { none: {} } });
	assert.deepEqual(await whereFor('Member', { roles: { mode: 'NEM', value: null, isRelation: true } }), { roles: { some: {} } });
});

// ── enums ───────────────────────────────────────────────────────────────────

test('enum EQ accepts a schema value and a list of them', async () => {
	assert.deepEqual(await whereFor('Member', { status: { mode: 'EQ', value: 'BANNED' } }), { status: { equals: 'BANNED' } });
	assert.deepEqual(await whereFor('Member', { status: { mode: 'EQ', value: ['ACTIVE', 'BANNED'] } }), {
		status: { in: ['ACTIVE', 'BANNED'] }
	});
});

test('an enum value the schema does not have is a 400 that lists the allowed values', async () => {
	await rejects('Member', { status: { mode: 'EQ', value: 'banned' } }, /"banned" is not one of ACTIVE, BANNED/);
	await rejects('Member', { status: { mode: 'EX', value: ['ACTIVE', 'GONE'] } }, /"GONE" is not one of ACTIVE, BANNED/);
});

// ── scalars ─────────────────────────────────────────────────────────────────

test('a date-only EQ covers the whole UTC day; EX excludes the whole day', async () => {
	assert.deepEqual(await whereFor('Member', { createdAt: { mode: 'EQ', value: '2026-12-05' } }), {
		createdAt: { gte: new Date('2026-12-05T00:00:00Z'), lt: new Date('2026-12-06T00:00:00Z') }
	});
	// Not `createdAt: { not: { gte, lt } }`: Prisma 7 negates each key of `not` separately, which matches no row.
	assert.deepEqual(await whereFor('Member', { createdAt: { mode: 'EX', value: '2026-12-05' } }), {
		NOT: [{ createdAt: { gte: new Date('2026-12-05T00:00:00Z'), lt: new Date('2026-12-06T00:00:00Z') } }]
	});
});

test('whole-day EX on two date fields of one group stacks both ranges, next to the other filters', async () => {
	const where = await whereFor('Member', {
		email: { mode: 'EQ', value: 'a' },
		createdAt: { mode: 'EX', value: '2026-12-05' },
		deletedAt: { mode: 'EX', value: '2026-12-01' }
	});
	assert.deepEqual(where, {
		email: { contains: 'a', mode: 'insensitive' },
		NOT: [
			{ createdAt: { gte: new Date('2026-12-05T00:00:00Z'), lt: new Date('2026-12-06T00:00:00Z') } },
			{ deletedAt: { gte: new Date('2026-12-01T00:00:00Z'), lt: new Date('2026-12-02T00:00:00Z') } }
		]
	});
});

test('no `not` object with more than one key is ever sent', async () => {
	const modes = { createdAt: ['EX', '2026-12-05'], age: ['EX', '3'], email: ['EX', 'a'], status: ['EX', ['ACTIVE']], deletedAt: ['EX', '2026-12-05T10:00:00Z'] };
	for (const [field, [mode, value]] of Object.entries(modes)) {
		const where = await whereFor('Member', { [field]: { mode, value } });
		JSON.stringify(where, (key, v) => {
			if (key === 'not' && v && typeof v === 'object' && !Array.isArray(v)) {
				assert.ok(Object.keys(v).length <= 1, `${field} ${mode}: multi-key not ${JSON.stringify(v)}`);
			}
			return v;
		});
	}
});

test('a date range ends at the start of the day after the end date', async () => {
	assert.deepEqual(await whereFor('Member', { createdAt: { mode: 'RG', value: ['2026-12-01', '2026-12-05'] } }), {
		createdAt: { gte: new Date('2026-12-01T00:00:00Z'), lt: new Date('2026-12-06T00:00:00Z') }
	});
});

test('an unparseable date is a 400', async () => {
	await rejects('Member', { createdAt: { mode: 'EQ', value: '2026-13-45' } }, /"2026-13-45" is not a date/);
	await rejects('Member', { createdAt: { mode: 'GT', value: 'yesterday' } }, /"yesterday" is not a date/);
});

test('numbers are coerced, and a non-number is a 400', async () => {
	assert.deepEqual(await whereFor('Member', { age: { mode: 'EQ', value: '30' } }), { age: { equals: 30 } });
	assert.deepEqual(await whereFor('Member', { age: { mode: 'GTE', value: '18' } }), { age: { gte: 18 } });
	await rejects('Member', { age: { mode: 'EQ', value: 'thirty' } }, /"thirty" is not a number/);
	await rejects('Member', { age: { mode: 'EQ', value: 2.5 } }, /2.5 is not a whole number/);
});

test('booleans accept true/false and their strings', async () => {
	assert.deepEqual(await whereFor('Member', { isVerified: { mode: 'EQ', value: 'false' } }), { isVerified: { equals: false } });
	await rejects('Member', { isVerified: { mode: 'EQ', value: 'maybe' } }, /"maybe" is not true or false/);
});

test('strings match case-insensitively by substring', async () => {
	assert.deepEqual(await whereFor('Member', { email: { mode: 'EQ', value: 'Gmail' } }), { email: { contains: 'Gmail', mode: 'insensitive' } });
});

test('EM/NEM on a nullable column use null; on a required column they never send null to Prisma', async () => {
	assert.deepEqual(await whereFor('Member', { deletedAt: { mode: 'EM', value: null } }), { deletedAt: null });
	assert.deepEqual(await whereFor('Member', { deletedAt: { mode: 'NEM', value: null } }), { deletedAt: { not: null } });
	assert.deepEqual(await whereFor('Member', { createdAt: { mode: 'EM', value: null } }), { createdAt: { in: [] } });
	assert.deepEqual(await whereFor('Member', { createdAt: { mode: 'NEM', value: null } }), {});
	assert.deepEqual(await whereFor('Member', { isVerified: { mode: 'EM', value: null } }), { isVerified: { equals: true, not: true } });
});

test('a scalar filter flagged isRelation (e.g. a `userId` filterField) stays a scalar `in`', async () => {
	assert.deepEqual(await whereFor('Member', { countryId: { mode: 'EQ', value: [4, 5], isRelation: true } }), { countryId: { in: [4, 5] } });
});

// ── OR groups ───────────────────────────────────────────────────────────────

async function whereForGroups(model, groups) {
	const { service, calls } = await makeService(`${model}Model`, model.charAt(0).toLowerCase() + model.slice(1));
	await service.getAll({ filters: groups, fields: ['id'], orderBy: { id: 'desc' }, offset: 0, limit: 10 });
	return calls[0].where;
}

test('groups are ORed; an empty placeholder group is skipped', async () => {
	assert.deepEqual(await whereForGroups('Member', [{}, { age: { mode: 'GT', value: 3 } }, { name: { mode: 'EM', value: null } }]), {
		OR: [{ age: { gt: 3 } }, { name: null }]
	});
	assert.deepEqual(await whereForGroups('Member', [{}]), {});
});

test('a group that matches every row widens the whole search, and never becomes `OR: [{}]`', async () => {
	// NEM on a required column is "no constraint". Dropping just that group would narrow
	// `everything OR age > 3` down to `age > 3`; sending `{}` inside OR matches nothing in Prisma 7.
	assert.deepEqual(
		await whereForGroups('Member', [{ age: { mode: 'GT', value: 3 } }, { createdAt: { mode: 'NEM', value: null } }]),
		{}
	);
});

test('a bad filter in a later group is a 400 even when an earlier group matches every row', async () => {
	const { service, calls } = await makeService('MemberModel', 'member');
	await assert.rejects(
		() => service.getAll({
			filters: [{ createdAt: { mode: 'NEM', value: null } }, { age: { mode: 'EQ', value: 'x' } }],
			fields: ['id'], orderBy: { id: 'desc' }, offset: 0, limit: 10
		}),
		(err) => err.status === 400 && /"x" is not a number/.test(err.message)
	);
	assert.equal(calls.length, 0);
});

// ── malformed filters are 400s ──────────────────────────────────────────────

test('an unknown field, an unknown mode and a JSON column are 400s', async () => {
	await rejects('Member', { nope: { mode: 'EQ', value: 1 } }, /Member has no field named "nope"/);
	await rejects('Member', { email: { mode: 'LIKE', value: 'a' } }, /unsupported mode "LIKE"/);
	await rejects('Member', { settings: { mode: 'EQ', value: 'x' } }, /JSON columns cannot be filtered/);
});
