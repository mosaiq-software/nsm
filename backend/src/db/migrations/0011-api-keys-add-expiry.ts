import { DataTypes } from 'sequelize';
import { MigrationParams } from '../migrator';

export const name = '0011-api-keys-add-expiry';

// sequelize.sync() never adds columns to an existing table. Keys made before this have no expiry.
const TABLE = 'ApiKeyModels';
const COLUMN = 'expiresAt';

export const up = async ({ context: qi }: MigrationParams): Promise<void> => {
    const columns = await qi.describeTable(TABLE).catch(() => null);
    if (columns && !(columns as Record<string, unknown>)[COLUMN]) {
        await qi.addColumn(TABLE, COLUMN, { type: DataTypes.INTEGER, allowNull: true });
    }
};

export const down = async ({ context: qi }: MigrationParams): Promise<void> => {
    await qi.removeColumn(TABLE, COLUMN).catch(() => {});
};
