import { Table, Column, Model, DataType, PrimaryKey, AutoIncrement, Default } from "sequelize-typescript";

@Table({
  tableName: "error_reports",
  timestamps: true,
})
export class ErrorReport extends Model {
  @PrimaryKey
  @AutoIncrement
  @Column(DataType.INTEGER)
  id!: number;

  @Column(DataType.INTEGER)
  userId?: number;

  @Column(DataType.STRING)
  userEmail?: string;

  @Column(DataType.STRING)
  userName?: string;

  @Column(DataType.STRING)
  errorTitle!: string;

  @Column(DataType.TEXT)
  errorMessage!: string;

  @Column(DataType.TEXT)
  userComments?: string;

  @Column(DataType.JSON)
  mediaInfo?: {
    title?: string;
    type?: string;
    id?: string | number;
    streamUrl?: string;
    category?: string;
  };

  @Column(DataType.JSON)
  deviceInfo?: {
    userAgent?: string;
    platform?: string;
    isTizen?: boolean;
    appUrl?: string;
  };

  @Default("open")
  @Column(DataType.STRING)
  status!: "open" | "in_progress" | "resolved" | "ignored";

  @Column(DataType.TEXT)
  resolutionNotes?: string;

  @Column(DataType.DATE)
  resolvedAt?: Date;
}
