import {
  Model,
  Table,
  Column,
  DataType,
  Index,
} from "sequelize-typescript";

@Table({
  tableName: "catalog_episodes",
  timestamps: true,
  indexes: [
    {
      unique: true,
      fields: ["profileId", "seriesId", "seasonId", "episodeId"],
    },
    {
      fields: ["profileId", "seriesId", "seasonId"],
    },
  ],
})
export class CatalogEpisode extends Model {
  @Index
  @Column(DataType.INTEGER)
  profileId!: number;

  @Column(DataType.STRING)
  seriesId!: string;

  @Column(DataType.STRING)
  seasonId!: string;

  @Column(DataType.STRING)
  episodeId!: string;

  @Column(DataType.INTEGER)
  seriesNumber!: number;

  @Column(DataType.STRING)
  title!: string;

  @Column(DataType.JSON)
  data!: any;
}
