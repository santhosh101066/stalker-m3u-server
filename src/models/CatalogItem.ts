import {
  Model,
  Table,
  Column,
  DataType,
  Index,
} from "sequelize-typescript";

@Table({
  tableName: "catalog_items",
  timestamps: true,
  indexes: [
    {
      unique: true,
      fields: ["profileId", "mediaType", "externalId"],
    },
    {
      fields: ["profileId", "mediaType", "categoryId"],
    },
    {
      fields: ["profileId", "mediaType", "title"],
    },
    {
      fields: ["profileId", "isAdult", "addedOrder"],
    },
    {
      fields: ["profileId", "isAdult", "categoryId", "addedOrder"],
    },
  ],
})
export class CatalogItem extends Model {
  @Index
  @Column(DataType.INTEGER)
  profileId!: number;

  @Column(DataType.STRING)
  mediaType!: "movie" | "series";

  @Column(DataType.STRING)
  externalId!: string;

  @Column(DataType.STRING)
  categoryId!: string;

  @Column(DataType.STRING)
  title!: string;

  @Column(DataType.INTEGER)
  addedOrder!: number;

  @Column({ type: DataType.BOOLEAN, defaultValue: false })
  isAdult!: boolean;

  @Column(DataType.JSON)
  data!: any;
}
