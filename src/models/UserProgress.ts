import { Table, Column, Model, DataType, PrimaryKey, Index } from "sequelize-typescript";

@Table({
    tableName: "user_progress",
    timestamps: true,
    indexes: [
        {
            fields: ["userId", "profileId", "updatedAt"],
        },
    ],
})
export class UserProgress extends Model {
    @PrimaryKey
    @Column(DataType.INTEGER)
    userId!: number;

    @PrimaryKey
    @Column(DataType.INTEGER)
    profileId!: number;

    @PrimaryKey
    @Column(DataType.STRING)
    mediaId!: string;

    @Column(DataType.FLOAT)
    progress!: number; // time in seconds

    @Column(DataType.BOOLEAN)
    completed!: boolean;

    @Column({ type: DataType.STRING, allowNull: true })
    mediaType!: string | null; // 'movie' | 'series' | 'tv'

    @Index
    @Column({ type: DataType.STRING, allowNull: true })
    seriesId!: string | null;

    @Column({ type: DataType.STRING, allowNull: true })
    seasonId!: string | null;

    @Column({ type: DataType.INTEGER, allowNull: true })
    episodeNumber!: number | null;

    @Column({ type: DataType.FLOAT, allowNull: true })
    duration!: number | null;

    @Column({ type: DataType.STRING, allowNull: true })
    title!: string | null;

    @Column({ type: DataType.TEXT, allowNull: true })
    posterUrl!: string | null;

    @Column(DataType.JSON)
    meta!: Record<string, any>;
}
