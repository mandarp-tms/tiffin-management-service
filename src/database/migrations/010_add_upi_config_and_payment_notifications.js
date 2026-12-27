const { DataTypes } = require('sequelize')

module.exports = {
    up: async (queryInterface) => {
        const transaction = await queryInterface.sequelize.transaction()
        try {
            const tableDesc = await queryInterface.describeTable('tiffin_centers')

            if (!tableDesc.upi_id) {
                await queryInterface.addColumn(
                    'tiffin_centers',
                    'upi_id',
                    {
                        type: DataTypes.STRING(100),
                        allowNull: true,
                    },
                    { transaction }
                )
            }

            if (!tableDesc.upi_payee_name) {
                await queryInterface.addColumn(
                    'tiffin_centers',
                    'upi_payee_name',
                    {
                        type: DataTypes.STRING(150),
                        allowNull: true,
                    },
                    { transaction }
                )
            }

            if (!tableDesc.payment_mode) {
                await queryInterface.addColumn(
                    'tiffin_centers',
                    'payment_mode',
                    {
                        type: DataTypes.STRING(30),
                        allowNull: false,
                        defaultValue: 'upi_direct',
                    },
                    { transaction }
                )
            }

            await transaction.commit()
        } catch (error) {
            await transaction.rollback()
            throw error
        }

        // PostgreSQL ALTER TYPE ADD VALUE cannot execute inside a transaction block on all versions
        const [cols] = await queryInterface.sequelize.query(`
            SELECT udt_name
            FROM information_schema.columns
            WHERE table_name = 'notifications' AND column_name = 'type'
            LIMIT 1
        `)

        const enumName = cols?.[0]?.udt_name
        if (enumName) {
            const newValues = ['payment_submitted', 'payment_confirmed', 'payment_rejected']
            for (const val of newValues) {
                await queryInterface.sequelize.query(
                    `ALTER TYPE "${enumName}" ADD VALUE IF NOT EXISTS '${val}'`
                )
            }
        }
    },

    down: async (queryInterface) => {
        const transaction = await queryInterface.sequelize.transaction()
        try {
            const tableDesc = await queryInterface.describeTable('tiffin_centers')

            if (tableDesc.payment_mode) {
                await queryInterface.removeColumn('tiffin_centers', 'payment_mode', { transaction })
            }
            if (tableDesc.upi_payee_name) {
                await queryInterface.removeColumn('tiffin_centers', 'upi_payee_name', { transaction })
            }
            if (tableDesc.upi_id) {
                await queryInterface.removeColumn('tiffin_centers', 'upi_id', { transaction })
            }

            await transaction.commit()
        } catch (error) {
            await transaction.rollback()
            throw error
        }
    },
}
