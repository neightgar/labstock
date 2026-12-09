/**
 * Attachment housekeeping for order invoices.
 *
 * One physical PDF can be linked from several orders (the same invoice file is
 * stored once and referenced by name). Files are therefore unlinked only when
 * no attachment row points at them any more.
 */
const path = require("path");
const fs = require("fs");

const prisma = require("../utils/prisma");
const { uploadDir } = require("../utils/upload");

/** Delete attachment rows of the given orders and their unreferenced files. */
async function removeAttachmentsForOrders(orderIds) {
  if (!orderIds || orderIds.length === 0) return 0;

  const rows = await prisma.attachment.findMany({
    where: { entityType: "order_item", entityId: { in: orderIds } },
  });
  if (rows.length === 0) return 0;

  await prisma.attachment.deleteMany({ where: { id: { in: rows.map((r) => r.id) } } });

  for (const filepath of new Set(rows.map((r) => r.filepath))) {
    const refs = await prisma.attachment.count({ where: { filepath } });
    if (refs === 0) fs.unlink(path.join(uploadDir, filepath), () => {});
  }

  return rows.length;
}

/** Delete a single attachment row; unlink the file when it is no longer used. */
async function removeAttachment(attachment) {
  await prisma.attachment.delete({ where: { id: attachment.id } });

  const refs = await prisma.attachment.count({ where: { filepath: attachment.filepath } });
  if (refs === 0) fs.unlink(path.join(uploadDir, attachment.filepath), () => {});
}

module.exports = { removeAttachmentsForOrders, removeAttachment };
