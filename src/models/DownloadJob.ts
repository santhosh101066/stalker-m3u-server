import { Model, Table, Column, DataType, Index } from "sequelize-typescript";

export type DownloadJobStatus =
  | "queued"
  | "downloading"
  | "muxing"
  | "ready"
  | "failed"
  | "expired";

@Table({
  tableName: "download_jobs",
  timestamps: true,
})
export class DownloadJob extends Model {
  @Column({ type: DataType.STRING, primaryKey: true })
  declare id: string;

  @Index
  @Column({ type: DataType.INTEGER, allowNull: true })
  userId!: number | null;

  @Column({ type: DataType.STRING, allowNull: true })
  userEmail!: string | null;

  @Column({ type: DataType.STRING, allowNull: false })
  title!: string;

  @Column({ type: DataType.STRING, allowNull: true })
  mediaId!: string | null;

  @Column({ type: DataType.BOOLEAN, defaultValue: false })
  isSeries!: boolean;

  @Column({ type: DataType.STRING, allowNull: true })
  series!: string | null;

  @Column({ type: DataType.TEXT, allowNull: true })
  cmd!: string | null;

  @Column({ type: DataType.TEXT, allowNull: true })
  pathParam!: string | null;

  @Index
  @Column({ type: DataType.STRING, defaultValue: "queued" })
  status!: DownloadJobStatus;

  @Column({ type: DataType.INTEGER, defaultValue: 0 })
  progress!: number;

  @Column({ type: DataType.INTEGER, defaultValue: 0 })
  downloadedSegments!: number;

  @Column({ type: DataType.INTEGER, defaultValue: 0 })
  totalSegments!: number;

  @Column({ type: DataType.BIGINT, defaultValue: 0 })
  downloadedBytes!: number;

  @Column({ type: DataType.BIGINT, allowNull: true })
  totalBytes!: number | null;

  @Column({ type: DataType.INTEGER, defaultValue: 0 })
  speedBps!: number;

  @Column({ type: DataType.STRING, allowNull: true })
  filePath!: string | null;

  @Column({ type: DataType.STRING, allowNull: true })
  fileName!: string | null;

  @Column({ type: DataType.BIGINT, allowNull: true })
  fileSize!: number | null;

  @Column({ type: DataType.TEXT, allowNull: true })
  error!: string | null;

  @Index
  @Column({ type: DataType.DATE, allowNull: true })
  expiresAt!: Date | null;

  @Column({ type: DataType.DATE, allowNull: true })
  completedAt!: Date | null;
}
