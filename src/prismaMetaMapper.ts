import _ from 'lodash';
import pi from '@prisma/internals';
import { DMMF, ReadonlyDeep } from '@prisma/client/runtime/client';
import { readFile } from 'fs/promises';
const { getDMMF } = pi

export interface PrismaMapperEntity {
    name: string;
    dbName: string | null;
    fields: DMMF.Field[];
    uniqueFields: string[][];
    uniqueIndexes: DMMF.uniqueIndex[];
    documentation?: string;
    primaryKey: DMMF.PrimaryKey | null;
    isGenerated?: boolean;
}
export interface PrismaMapperEntityField {
    kind: DMMF.FieldKind;
    name: string;
    isRequired: boolean;
    isList: boolean;
    isUnique: boolean;
    isId: boolean;
    isReadOnly: boolean;
    isGenerated?: boolean;
    isUpdatedAt?: boolean;
    /**
     * Describes the data type in the same the way it is defined in the Prisma schema:
     * BigInt, Boolean, Bytes, DateTime, Decimal, Float, Int, JSON, String, $ModelName
     */
    type: string;
    dbName?: string | null;
    hasDefaultValue: boolean;
    default?: DMMF.FieldDefault | DMMF.FieldDefaultScalar | DMMF.FieldDefaultScalar[];
    relationFromFields?: string[];
    relationToFields?: string[];
    relationOnDelete?: string;
    relationName?: string;
    documentation?: string;
}

export class PrismaMetaMapper {

    static relativePrismaFilePath: string = "./prisma/schema.prisma"
    private static cache: Record<string, PrismaMapperEntity> | null = null;
    private static enumCache: Record<string, string[]> | null = null;

    static invalidateCache() {
        PrismaMetaMapper.cache = null;
        PrismaMetaMapper.enumCache = null;
    }

    static normalizeEntityName(entityName: string) {
        return _.upperFirst(_.camelCase(entityName.replace(/Model$/, ''))) as string
    }

    static async getDMMF(overrideRelativePrismaFilePath?: string): Promise<ReadonlyDeep<{
        datamodel: DMMF.Datamodel;
        schema: DMMF.Schema;
        mappings: DMMF.Mappings;
    }>> {
        const dmmf = await getDMMF({
            datamodel: await readFile(overrideRelativePrismaFilePath ?? this.relativePrismaFilePath, 'utf-8')
        })
        return dmmf
    }

    static async getEntity(entityName: string) {
        const tablesInfo = await this.getTablesInfo()
        const exactEntityName = _.upperFirst(_.camelCase(entityName))
        const entity = tablesInfo[entityName] ?? tablesInfo[exactEntityName] ?? tablesInfo[this.normalizeEntityName(entityName)]
        if (!entity) {
            throw new Error(`Unknown Prisma entity "${entityName}"`)
        }
        return entity
    }

    static async getEntityFieldMapping(entityName: string) {
        const { fields } = await this.getEntity(entityName)
        return _.transform(fields, (result, field) => {
            result[field.name] = field;
        }, {}) as Promise<Record<string, PrismaMapperEntityField>>
    }

    static async getTablesInfo() {
        if (PrismaMetaMapper.cache) return PrismaMetaMapper.cache;
        await this.loadDatamodel()
        return PrismaMetaMapper.cache;
    }

    /** Enum name → its values, e.g. `{ JobStatus: ['PENDING', 'SUCCEEDED', …] }`. */
    static async getEnumsInfo() {
        if (PrismaMetaMapper.enumCache) return PrismaMetaMapper.enumCache;
        await this.loadDatamodel()
        return PrismaMetaMapper.enumCache;
    }

    private static async loadDatamodel() {
        const dmmf = await this.getDMMF()
        PrismaMetaMapper.cache = _.transform(dmmf.datamodel.models, (finalInfoMap, value) => {
            finalInfoMap[value.name] = value
        }, {}) as Record<string, PrismaMapperEntity>;
        PrismaMetaMapper.enumCache = _.transform(dmmf.datamodel.enums ?? [], (enums, value) => {
            enums[value.name] = value.values.map((v) => v.name)
        }, {}) as Record<string, string[]>;
    }
}
