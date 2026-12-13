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
  row.height = 25;
  row.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: "FFFFFFFF" }, size: 11 };
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF242933" } };
    cell.alignment = { vertical: "middle", horizontal: "center" };
    cell.border = {
      top: { style: "thin", color: { argb: "FFC8A02E" } },
      bottom: { style: "medium", color: { argb: "FFC8A02E" } }
    };
  });
}

export async function buildDownloadsWorkbook(orders, templates = [], accessCodes = []) {
  const wb = new ExcelJS.Workbook();
  wb.creator = "SP Lab Portal";
  wb.created = new Date();

  const classMap = new Map();
  const moduleMap = new Map();
  const variantMap = new Map();

  for (const tpl of templates) {
    variantMap.set(tpl.id, {
      moduleTitle: tpl.module?.title || "",
      slotIndex: tpl.slotIndex,
      label: tpl.label,
      originalFilename: tpl.originalFilename,
      assigned: 0,
      downloads: 0
    });
  }

  for (const ord of orders) {
    if (!classMap.has(ord.classLabel)) {
      classMap.set(ord.classLabel, {
        classLabel: ord.classLabel,
        branch: ord.branch,
        section: ord.section,
        orders: 0,
        fileDownloads: 0,
        revenue: 0,
        utrPaid: 0,
        codeBypass: 0,
        donationSkip: 0,
        verified: 0,
        flagged: 0,
        usns: new Set()
      });
    }
    const c = classMap.get(ord.classLabel);
    c.orders += 1;
    c.fileDownloads += ord.downloadCount;
    c.revenue += ord.amountPaidInr;
    c.usns.add(ord.usn);
    if (ord.accessMethod === "UPI_UTR" || ord.accessMethod === "DONATION_PAID") c.utrPaid += 1;
    if (ord.accessMethod === "ONE_TIME_CODE") c.codeBypass += 1;
    if (ord.accessMethod === "DONATION_SKIP") c.donationSkip += 1;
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
    m.revenue += ord.amountPaidInr;
    m.usns.add(ord.usn);

    for (const item of ord.items) {
      if (!variantMap.has(item.templateId)) {
        variantMap.set(item.templateId, {
          moduleTitle: ord.moduleTitle,
          slotIndex: item.slotIndex,
          label: item.templateLabel,
          originalFilename: "(removed)",
          assigned: 0,
          downloads: 0
        });
      }
      const v = variantMap.get(item.templateId);
      v.assigned += 1;
      v.downloads += item.downloadCount;
    }
  }

  // Sheet 1: Class Summary
  const wsClass = wb.addWorksheet("Class Summary", { views: [{ state: "frozen", ySplit: 1 }] });
  wsClass.columns = [
    { header: "Class", key: "classLabel", width: 26 },
    { header: "Branch", key: "branch", width: 18 },
    { header: "Section", key: "section", width: 10 },
    { header: "Total Orders", key: "orders", width: 14 },
    { header: "Unique Students", key: "uniqueStudents", width: 16 },
    { header: "Total PDF Downloads", key: "fileDownloads", width: 20 },
    { header: "Paid / UTR Orders", key: "utrPaid", width: 17 },
    { header: "Code Bypasses", key: "codeBypass", width: 15 },
    { header: "Donation Skips", key: "donationSkip", width: 15 },
    { header: "Revenue (INR)", key: "revenue", width: 16 },
    { header: "Verified", key: "verified", width: 12 },
    { header: "Flagged", key: "flagged", width: 12 }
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
      utrPaid: row.utrPaid,
      codeBypass: row.codeBypass,
      donationSkip: row.donationSkip,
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
      utrPaid: { formula: `SUM(G2:G${lastClassRow})` },
      codeBypass: { formula: `SUM(H2:H${lastClassRow})` },
      donationSkip: { formula: `SUM(I2:I${lastClassRow})` },
      revenue: { formula: `SUM(J2:J${lastClassRow})` },
      verified: { formula: `SUM(K2:K${lastClassRow})` },
      flagged: { formula: `SUM(L2:L${lastClassRow})` }
    });
    totalRow.font = { bold: true };
    totalRow.eachCell((cell) => {
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF7F2E2" } };
      cell.border = { top: { style: "thin", color: { argb: "FF242933" } } };
    });
  }
  wsClass.getColumn("revenue").numFmt = "₹#,##0";

  // Sheet 2: Module & Variant Fairness Stats
  const wsMod = wb.addWorksheet("Module & Variant Stats", { views: [{ state: "frozen", ySplit: 1 }] });
  wsMod.columns = [
    { header: "Module", key: "moduleTitle", width: 34 },
    { header: "Slot", key: "slotIndex", width: 10 },
    { header: "PDF Variant Label", key: "label", width: 30 },
    { header: "Source Filename", key: "originalFilename", width: 28 },
    { header: "Times Assigned", key: "assigned", width: 16 },
    { header: "Total Downloads", key: "downloads", width: 16 }
  ];
  styleHeaderRow(wsMod.getRow(1));
  for (const v of variantMap.values()) {
    wsMod.addRow(v);
  }

  // Sheet 3: All Downloads Audit Log
  const wsAll = wb.addWorksheet("All Downloads", { views: [{ state: "frozen", ySplit: 1 }] });
  wsAll.columns = [
    { header: "Date & Time (IST)", key: "createdAt", width: 22 },
    { header: "Student Name", key: "studentName", width: 22 },
    { header: "USN", key: "usn", width: 15 },
    { header: "Branch", key: "branch", width: 16 },
    { header: "Section", key: "section", width: 9 },
    { header: "Class", key: "classLabel", width: 23 },
    { header: "Module", key: "moduleTitle", width: 30 },
    { header: "Access Method", key: "accessMethod", width: 16 },
    { header: "Amount (INR)", key: "amountPaidInr", width: 14 },
    { header: "UTR / Code", key: "credential", width: 18 },
    { header: "Status", key: "utrStatus", width: 13 },
    { header: "Assigned PDF Variant(s)", key: "variants", width: 34 },
    { header: "Generated Filename(s)", key: "filenames", width: 30 },
    { header: "File Downloads", key: "downloadCount", width: 14 },
    { header: "Device", key: "deviceInfo", width: 18 },
    { header: "IP Address", key: "ipAddress", width: 16 }
  ];
  styleHeaderRow(wsAll.getRow(1));
  wsAll.autoFilter = "A1:P1";

  for (const ord of orders) {
    const r = wsAll.addRow({
      createdAt: formatIST(ord.createdAt),
      studentName: ord.studentName,
      usn: ord.usn,
      branch: ord.branch,
      section: ord.section,
      classLabel: ord.classLabel,
      moduleTitle: ord.moduleTitle,
      accessMethod: ord.accessMethod,
      amountPaidInr: ord.amountPaidInr,
      credential: ord.utrNumber || ord.codeUsed || "-",
      utrStatus: ord.utrStatus,
      variants: ord.items.map((i) => `[S${i.slotIndex}] ${i.templateLabel}`).join(" | "),
      filenames: ord.items.map((i) => i.generatedFilename).join(" | "),
      downloadCount: ord.downloadCount,
      deviceInfo: ord.deviceInfo || "",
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
  wsAll.getColumn("amountPaidInr").numFmt = "₹#,##0";

  // Sheet 4: One-Time Codes Log
  const wsCodes = wb.addWorksheet("Access Codes Log", { views: [{ state: "frozen", ySplit: 1 }] });
  wsCodes.columns = [
    { header: "Code", key: "code", width: 18 },
    { header: "Scope", key: "scope", width: 28 },
    { header: "Max Uses", key: "maxUses", width: 12 },
    { header: "Used Count", key: "usedCount", width: 12 },
    { header: "Active", key: "isActive", width: 10 },
    { header: "Note", key: "note", width: 22 },
    { header: "Redeemed By (USN & Time)", key: "redemptions", width: 42 }
  ];
  styleHeaderRow(wsCodes.getRow(1));
  for (const ac of accessCodes) {
    wsCodes.addRow({
      code: ac.code,
      scope: ac.module ? ac.module.title : "All Modules",
      maxUses: ac.maxUses,
      usedCount: ac.usedCount,
      isActive: ac.isActive ? "Yes" : "No",
      note: ac.note || "",
      redemptions: (ac.redemptions || [])
        .map((red) => `${red.usn} (${red.studentName}, ${formatIST(red.redeemedAt)})`)
        .join(" | ")
    });
  }

  // Sheet 5: Flagged & Review
  const wsFlag = wb.addWorksheet("Flagged & Review", { views: [{ state: "frozen", ySplit: 1 }] });
  wsFlag.columns = [
    { header: "Date & Time (IST)", key: "createdAt", width: 22 },
    { header: "Student Name", key: "studentName", width: 22 },
    { header: "USN", key: "usn", width: 15 },
    { header: "Class", key: "classLabel", width: 24 },
    { header: "Module", key: "moduleTitle", width: 28 },
    { header: "UTR Number", key: "utrNumber", width: 18 },
    { header: "IP Address", key: "ipAddress", width: 16 }
  ];
  styleHeaderRow(wsFlag.getRow(1));
  for (const ord of orders.filter((o) => o.utrStatus === "FLAGGED")) {
    wsFlag.addRow({
      createdAt: formatIST(ord.createdAt),
      studentName: ord.studentName,
      usn: ord.usn,
      classLabel: ord.classLabel,
      moduleTitle: ord.moduleTitle,
      utrNumber: ord.utrNumber,
      ipAddress: ord.ipAddress || ""
    });
  }

  return wb.xlsx.writeBuffer();
}

export async function buildStudentsExcel(orders = [], ipLogs = []) {
  const wb = new ExcelJS.Workbook();
  wb.creator = "SP Lab Portal";
  wb.created = new Date();

  const studentMap = new Map();
  const upsert = (usnRaw, nameRaw, branchRaw, sectionRaw, classRaw, ipRaw, ts) => {
    const usn = String(usnRaw || "").trim().toUpperCase();
    if (!usn) return null;
    if (!studentMap.has(usn)) {
      studentMap.set(usn, {
        usn,
        name: String(nameRaw || "").trim(),
        branch: String(branchRaw || "").trim(),
        section: String(sectionRaw || "").trim(),
        classLabel: String(classRaw || "").trim(),
        ips: new Set(),
        orders: 0,
        downloads: 0,
        paidInr: 0,
        lastSeen: ts ? new Date(ts) : new Date(0)
      });
    }
    const rec = studentMap.get(usn);
    if (nameRaw && (!rec.name || (ts && new Date(ts) >= rec.lastSeen))) rec.name = String(nameRaw).trim();
    if (classRaw && !rec.classLabel) rec.classLabel = String(classRaw).trim();
    if (ipRaw) rec.ips.add(String(ipRaw).trim());
    if (ts && new Date(ts) > rec.lastSeen) rec.lastSeen = new Date(ts);
    return rec;
  };

  for (const ord of orders) {
    const rec = upsert(ord.usn, ord.studentName, ord.branch, ord.section, ord.classLabel, ord.ipAddress, ord.createdAt);
    if (rec) {
      rec.orders += 1;
      rec.downloads += Number(ord.downloadCount || 0);
      rec.paidInr += Number(ord.amountPaidInr ?? ord.priceInr ?? 0);
    }
  }
  for (const log of ipLogs) {
    upsert(log.usn, log.student_name, log.branch, log.section, log.class_label, log.ip_address, log.created_at);
  }

  const wsDir = wb.addWorksheet("USN & Name Table", { views: [{ state: "frozen", ySplit: 1 }] });
  wsDir.columns = [
    { header: "S.No", key: "sno", width: 8 },
    { header: "USN", key: "usn", width: 18 },
    { header: "Student Name", key: "name", width: 26 },
    { header: "Class", key: "classLabel", width: 24 },
    { header: "IP Address(es)", key: "ips", width: 28 },
    { header: "Orders", key: "orders", width: 10 },
    { header: "PDF Downloads", key: "downloads", width: 15 },
    { header: "Paid (INR)", key: "paidInr", width: 13 },
    { header: "Last Seen (IST)", key: "lastSeen", width: 22 }
  ];
  styleHeaderRow(wsDir.getRow(1));

  const sorted = [...studentMap.values()].sort((a, b) => b.lastSeen.getTime() - a.lastSeen.getTime());
  sorted.forEach((s, idx) => {
    wsDir.addRow({
      sno: idx + 1,
      usn: s.usn,
      name: s.name,
      classLabel: s.classLabel || "-",
      ips: [...s.ips].join(", ") || "-",
      orders: s.orders,
      downloads: s.downloads,
      paidInr: s.paidInr,
      lastSeen: s.lastSeen.getTime() > 0 ? formatIST(s.lastSeen) : "-"
    });
  });
  wsDir.autoFilter = "A1:I1";

  const wsIp = wb.addWorksheet("Name & IP Log", { views: [{ state: "frozen", ySplit: 1 }] });
  wsIp.columns = [
    { header: "Timestamp (IST)", key: "time", width: 22 },
    { header: "Student Name", key: "name", width: 26 },
    { header: "USN", key: "usn", width: 18 },
    { header: "Class", key: "classLabel", width: 24 },
    { header: "IP Address", key: "ip", width: 20 },
    { header: "Event", key: "event", width: 24 }
  ];
  styleHeaderRow(wsIp.getRow(1));

  for (const log of ipLogs) {
    wsIp.addRow({
      time: formatIST(log.created_at),
      name: log.student_name,
      usn: log.usn,
      classLabel: log.class_label || "-",
      ip: log.ip_address || "-",
      event: log.event_type || "UNLOCK"
    });
  }
  wsIp.autoFilter = "A1:F1";

  return wb.xlsx.writeBuffer();
}
