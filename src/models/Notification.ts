import { Model, Table, Column, DataType, Index } from "sequelize-typescript";

export type NotificationType =
  | "info"
  | "success"
  | "warning"
  | "new_content"
  | "device"
  | "report";

@Table({
  tableName: "notifications",
  timestamps: true,
})
export class Notification extends Model {
  @Index
  @Column({ type: DataType.INTEGER, allowNull: true })
  userId!: number | null; // null = global broadcast to all users

  @Column({ type: DataType.STRING, defaultValue: "info" })
  type!: NotificationType;

  @Column(DataType.STRING)
  title!: string;

  @Column(DataType.TEXT)
  message!: string;

  @Column({ type: DataType.JSON, allowNull: true })
  meta!: Record<string, any> | null;

  @Column({ type: DataType.JSON, defaultValue: [] })
  readBy!: string[];

  @Column({ type: DataType.JSON, defaultValue: [] })
  dismissedBy!: string[];
}
