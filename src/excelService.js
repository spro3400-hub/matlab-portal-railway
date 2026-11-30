import ExcelJS from "exceljs";

function formatIST(date) {
  return new Date(date).toLocaleString("en-IN", {
    timeZone: "Asia/Kolkata",
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true
  });
}

function styleHeaderRow(row) {
  row.height = 24;
  row.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: "FFFFFFFF" }, size: 11 };
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF2F3542" } };
    cell.alignment = { vertical: "middle", horizontal: "center" };
    cell.border = {
      top: { style: "thin", color: { argb: "FFD4AF37" } },
      bottom: { style: "medium", color: { argb: "FFD4AF37" } }
    };
  });
}

export async function buildDownloadsWorkbook(orders) {
  const wb = new ExcelJS.Workbook();
  wb.creator = "SP Homework Portal";
  wb.created = new Date();

  const classMap = new Map();
  const moduleMap = new Map();

  for (const ord of orders) {
    if (!classMap.has(ord.classLabel)) {
      classMap.set(ord.classLabel, {
        classLabel: ord.classLabel,
        branch: ord.branch,
        section: ord.section,
        orders: 0,
        fileDownloads: 0,
        revenue: 0,
        verified: 0,
        flagged: 0,
        usns: new Set()
      });
    }
    const c = classMap.get(ord.classLabel);
    c.orders += 1;
    c.fileDownloads += ord.downloadCount;
    c.revenue += ord.priceInr;
    c.usns.add(ord.usn);
    if (ord.utrStatus === "VERIFIED") c.verified += 1;
    if (ord.utrStatus === "FLAGGED") c.flagged += 1;

    if (!moduleMap.has(ord.moduleTitle)) {
      moduleMap.set(ord.moduleTitle, {
        moduleTitle: ord.moduleTitle,
        orders: 0,
        fileDownloads: 0,
        revenue: 0,
        usns: new Set()
      });
    }
    const m = moduleMap.get(ord.moduleTitle);
    m.orders += 1;
    m.fileDownloads += ord.downloadCount;
    m.revenue += ord.priceInr;
    m.usns.add(ord.usn);
  }

  const wsClass = wb.addWorksheet("Class Summary", { views: [{ state: "frozen", ySplit: 1 }] });
  wsClass.columns = [
    { header: "Class", key: "classLabel", width: 26 },
    { header: "Branch", key: "branch", width: 18 },
    { header: "Section", key: "section", width: 12 },
    { header: "Total Orders", key: "orders", width: 15 },
    { header: "Unique Students", key: "uniqueStudents", width: 17 },
    { header: "Total PDF Downloads", key: "fileDownloads", width: 20 },
    { header: "Revenue (INR)", key: "revenue", width: 16 },
    { header: "Verified UTRs", key: "verified", width: 15 },
    { header: "Flagged UTRs", key: "flagged", width: 15 }
  ];
  styleHeaderRow(wsClass.getRow(1));

  const sortedClasses = [...classMap.values()].sort((a, b) => b.orders - a.orders);
  for (const row of sortedClasses) {
    wsClass.addRow({
      classLabel: row.classLabel,
      branch: row.branch,
      section: row.section,
      orders: row.orders,
      uniqueStudents: row.usns.size,
      fileDownloads: row.fileDownloads,
      revenue: row.revenue,
      verified: row.verified,
      flagged: row.flagged
    });
  }

  const lastClassRow = wsClass.rowCount;
  if (lastClassRow >= 2) {
    const totalRow = wsClass.addRow({
      classLabel: "GRAND TOTAL",
      branch: "",
      section: "",
      orders: { formula: `SUM(D2:D${lastClassRow})` },
      uniqueStudents: { formula: `SUM(E2:E${lastClassRow})` },
      fileDownloads: { formula: `SUM(F2:F${lastClassRow})` },
      revenue: { formula: `SUM(G2:G${lastClassRow})` },
      verified: { formula: `SUM(H2:H${lastClassRow})` },
      flagged: { formula: `SUM(I2:I${lastClassRow})` }
    });
    totalRow.font = { bold: true };
    totalRow.eachCell((cell) => {
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF4EFE1" } };
      cell.border = { top: { style: "thin", color: { argb: "FF2F3542" } } };
    });
  }
  wsClass.getColumn("revenue").numFmt = "₹#,##0";

  const wsModule = wb.addWorksheet("Module Summary", { views: [{ state: "frozen", ySplit: 1 }] });
  wsModule.columns = [
    { header: "Module", key: "moduleTitle", width: 34 },
    { header: "Total Orders", key: "orders", width: 16 },
    { header: "Unique Students", key: "uniqueStudents", width: 17 },
    { header: "Total PDF Downloads", key: "fileDownloads", width: 20 },
    { header: "Revenue (INR)", key: "revenue", width: 16 }
  ];
  styleHeaderRow(wsModule.getRow(1));
  for (const row of moduleMap.values()) {
    wsModule.addRow({
      moduleTitle: row.moduleTitle,
      orders: row.orders,
      uniqueStudents: row.usns.size,
      fileDownloads: row.fileDownloads,
      revenue: row.revenue
    });
  }
  wsModule.getColumn("revenue").numFmt = "₹#,##0";

  const wsAll = wb.addWorksheet("All Downloads", { views: [{ state: "frozen", ySplit: 1 }] });
  wsAll.columns = [
    { header: "Date & Time (IST)", key: "createdAt", width: 22 },
    { header: "Student Name", key: "studentName", width: 24 },
    { header: "USN", key: "usn", width: 16 },
    { header: "Branch", key: "branch", width: 16 },
    { header: "Section", key: "section", width: 10 },
    { header: "Class", key: "classLabel", width: 24 },
    { header: "Module", key: "moduleTitle", width: 30 },
    { header: "Price (INR)", key: "priceInr", width: 13 },
    { header: "UTR Number", key: "utrNumber", width: 18 },
    { header: "UTR Status", key: "utrStatus", width: 13 },
    { header: "Selected PDF Variant(s)", key: "variants", width: 34 },
    { header: "Generated Filename(s)", key: "filenames", width: 30 },
    { header: "File Downloads", key: "downloadCount", width: 15 },
    { header: "IP Address", key: "ipAddress", width: 18 }
  ];
  styleHeaderRow(wsAll.getRow(1));
  wsAll.autoFilter = "A1:N1";

  for (const ord of orders) {
    const r = wsAll.addRow({
      createdAt: formatIST(ord.createdAt),
      studentName: ord.studentName,
      usn: ord.usn,
      branch: ord.branch,
      section: ord.section,
      classLabel: ord.classLabel,
      moduleTitle: ord.moduleTitle,
      priceInr: ord.priceInr,
      utrNumber: ord.utrNumber,
      utrStatus: ord.utrStatus,
      variants: ord.items.map((i) => `[S${i.slotIndex}] ${i.templateLabel}`).join(" | "),
      filenames: ord.items.map((i) => i.generatedFilename).join(" | "),
      downloadCount: ord.downloadCount,
      ipAddress: ord.ipAddress || ""
    });
    if (ord.utrStatus === "FLAGGED") {
      r.getCell("utrStatus").fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFEE2E2" } };
      r.getCell("utrStatus").font = { color: { argb: "FF991B1B" }, bold: true };
    } else if (ord.utrStatus === "VERIFIED") {
      r.getCell("utrStatus").fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFDCFCE7" } };
      r.getCell("utrStatus").font = { color: { argb: "FF166534" }, bold: true };
    }
  }
  wsAll.getColumn("priceInr").numFmt = "₹#,##0";

  return wb.xlsx.writeBuffer();
}
