import { DataTypes } from 'sequelize';
import { MigrationParams } from '../migrator';

export const name = '0012-api-keys-add-scope';

// Every key made before this was for one project, which is what the default says.
const TABLE = 'ApiKeyModels';

export const up = async ({ context: qi }: MigrationParams): Promise<void> => {
    const columns = (await qi.describeTable(TABLE).catch(() => null)) as Record<string, unknown> | null;
    if (!columns) return;
    if (!columns.scope) await qi.addColumn(TABLE, 'scope', { type: DataTypes.STRING, allowNull: false, defaultValue: 'project' });
    if (!columns.teamId) await qi.addColumn(TABLE, 'teamId', { type: DataTypes.STRING, allowNull: true });
};

export const down = async ({ context: qi }: MigrationParams): Promise<void> => {
    // Without the column a wider key would look like a broken project key, so those go first.
    await qi.sequelize.query(`DELETE FROM ${TABLE} WHERE scope != 'project'`).catch(() => {});
    await qi.removeColumn(TABLE, 'scope').catch(() => {});
    await qi.removeColumn(TABLE, 'teamId').catch(() => {});
};
