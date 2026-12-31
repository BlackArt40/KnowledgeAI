export interface PdfSectionSpec {
  chunkId: string;
  marker: string;
}

export interface PdfSourceSpec {
  docId: string;
  fileName: string;
  docName: string;
  markers: PdfSectionSpec[];
  pages: string[][];
}

/**
 * Three synthetic enterprise PDF documents (English; Type1 Helvetica WinAnsi).
 * Each page begins its first section with a page marker that survives pdfjs
 * text extraction. Chunks are exact slices of `parseDocument` output between
 * section markers (see build-corpus.ts).
 */
export const PDF_SOURCES: PdfSourceSpec[] = [
  {
    docId: "pdf_access",
    fileName: "Access_Control_Cryptography_Standard.pdf",
    docName: "Access Control and Cryptography Standard.pdf",
    markers: [
      { chunkId: "pac_c1", marker: "Section 1.1 Badge and MFA Issuance" },
      { chunkId: "pac_c2", marker: "Section 1.4 Access Recertification" },
      { chunkId: "pac_c3", marker: "Section 2.3 Password Baseline" },
      { chunkId: "pac_c4", marker: "Section 3.1 Privileged Session Recording" },
      { chunkId: "pac_c5", marker: "Section 3.5 Cryptographic Key Escrow" },
      { chunkId: "pac_c6", marker: "Section 4.2 Visitor Escort and Tailgating" },
    ],
    pages: [
      [
        "Section 1.1 Badge and MFA Issuance (Page 1 of 3)",
        "All permanent employees receive a smart proximity badge linked to their corporate identity within two business days",
        "of onboarding. Badge PIN codes must be between six and ten digits and are changed at least every 365 days.",
        "Physical access to production server rooms requires both the smart badge and a FIDO2 hardware security key.",
        "Section 1.4 Access Recertification",
        "System owners must complete access recertification for privileged roles every quarter. Each recertification",
        "campaign closes 20 calendar days after opening. Any entitlement not explicitly re-approved by the system owner",
        "is automatically revoked at 23:59 UTC on the closing day, without an additional grace period.",
        "Internal document - Information Security Governance - controlled distribution only.",
      ],
      [
        "Section 2.3 Password Baseline (Page 2 of 3)",
        "Corporate passwords must contain at least 14 characters. Complexity composition rules (forcing symbol mixes)",
        "are optional when length exceeds 16 characters, but every password is screened against an offline blocklist",
        "of 4.2 billion compromised credentials at the moment it is set or changed.",
        "Section 3.1 Privileged Session Recording",
        "All interactive sessions on production database jump hosts and domain controllers are recorded with full",
        "keystroke and terminal output capture. Session recordings are retained for 400 days in tamper-evident storage.",
        "Security reviewers audit a random sample of 5 percent of recordings each calendar month.",
        "Internal document - Information Security Governance - controlled distribution only.",
      ],
      [
        "Section 3.5 Cryptographic Key Escrow (Page 3 of 3)",
        "Backup decryption keys for offline recovery are split into two halves and stored in separate fire-rated safes.",
        "Safe combinations rotate every 180 days and immediately after any personnel transfer from the custody team.",
        "Section 4.2 Visitor Escort and Tailgating",
        "Contractors and visitors on temporary badges may enter office areas only when accompanied by a badged sponsor.",
        "Following another person through a controlled door without badging in (tailgating) is treated as a security",
        "violation: badge privileges are suspended for 7 days on a second confirmed offense and require security training.",
        "End of document - version 4.2 - approved by Chief Information Security Officer.",
      ],
    ],
  },
  {
    docId: "pdf_contract",
    fileName: "Master_Services_Agreement_Terms.pdf",
    docName: "Master Services Agreement Commercial Terms.pdf",
    markers: [
      { chunkId: "msa_c1", marker: "Clause 7.2 Termination for Convenience" },
      { chunkId: "msa_c2", marker: "Clause 8.1 Limitation of Liability" },
      { chunkId: "msa_c3", marker: "Clause 9.3 Intellectual Property Indemnification" },
      { chunkId: "msa_c4", marker: "Clause 11.4 Force Majeure Termination" },
      { chunkId: "msa_c5", marker: "Clause 14.2 Governing Law and Arbitration" },
      { chunkId: "msa_c6", marker: "Clause 15.1 Publicity and Logo Use" },
    ],
    pages: [
      [
        "Clause 7.2 Termination for Convenience (Page 1 of 3)",
        "Either party may terminate the master agreement for convenience by delivering written notice at least 75 days",
        "before the intended termination date. Upon termination, the customer pays all non-cancellable subscription fees",
        "for the current order form term and any third-party license commitments already incurred on the customer's behalf.",
        "Clause 8.1 Limitation of Liability",
        "Except as expressly carved out in Clause 9.3, each party's aggregate liability arising out of or relating to",
        "this agreement shall not exceed the total fees actually paid by the customer to the vendor in the 18 months",
        "immediately preceding the event giving rise to the claim. Neither party is liable for indirect lost profits.",
        "Master Services Agreement - Confidential Commercial Terms - page 1 continues on page 2.",
      ],
      [
        "Clause 9.3 Intellectual Property Indemnification (Page 2 of 3)",
        "The vendor shall defend and indemnify the customer against third-party claims alleging that the paid platform",
        "infringes a registered patent or copyright. The indemnification obligations under this Clause 9.3 are expressly",
        "excluded from and are not limited by the aggregate liability cap set forth in Clause 8.1.",
        "Clause 11.4 Force Majeure Termination",
        "If a force majeure event prevents a party from performing its material obligations continuously for more than",
        "45 consecutive days, the unaffected party may terminate the affected order form immediately by written notice.",
        "During a force majeure suspension, recurring subscription fees are prorated only after the first 15 days.",
        "Master Services Agreement - Confidential Commercial Terms - page 2 continues on page 3.",
      ],
      [
        "Clause 14.2 Governing Law and Arbitration (Page 3 of 3)",
        "This agreement is governed by and construed in accordance with the laws of the Republic of Singapore, without",
        "regard to conflict-of-laws rules. Any dispute not resolved within 30 days of negotiation shall be referred to",
        "final and binding arbitration administered by SIAC with its legal seat in Singapore and proceedings in English.",
        "Clause 15.1 Publicity and Logo Use",
        "The vendor may not use the customer's company name, logo, or trade name in marketing materials, customer lists,",
        "press releases, or case studies without the customer's prior written consent from its marketing director.",
        "End of Master Services Agreement extract - executed template reference MSA-2026-R4.",
      ],
    ],
  },
  {
    docId: "pdf_sensor",
    fileName: "TH900_Sensor_Datasheet.pdf",
    docName: "TH-900 Industrial Temperature Sensor Datasheet.pdf",
    markers: [
      { chunkId: "sen_c1", marker: "Section 1.2 Operating Environment" },
      { chunkId: "sen_c2", marker: "Section 1.6 Ingress Protection Rating" },
      { chunkId: "sen_c3", marker: "Section 2.4 Power Supply Requirements" },
      { chunkId: "sen_c4", marker: "Section 3.2 Modbus RTU Defaults" },
      { chunkId: "sen_c5", marker: "Section 4.1 Measurement Accuracy" },
      { chunkId: "sen_c6", marker: "Section 5.3 Calibration and Warranty" },
    ],
    pages: [
      [
        "Section 1.2 Operating Environment (Page 1 of 3)",
        "The TH-900 industrial temperature probe operates continuously in ambient temperatures from -40 degrees C to",
        "+85 degrees C. Non-condensing relative humidity tolerance spans 0 to 95 percent. Storage temperature range",
        "when powered off is -40 degrees C to +90 degrees C. Above +75 degrees C ambient, derate accuracy specifications.",
        "Section 1.6 Ingress Protection Rating",
        "The stainless-steel probe housing and factory-sealed cable gland carry an IP67 ingress protection rating under",
        "IEC 60529. IP67 permits temporary immersion in fresh water at a depth of 1 meter for up to 30 minutes; it is",
        "not rated for continuous submersion or high-pressure hot water washdown.",
        "Engineering reference datasheet TH900-DS rev 2.6 - page 1 of 3.",
      ],
      [
        "Section 2.4 Power Supply Requirements (Page 2 of 3)",
        "Nominal supply voltage is 24V DC. The accepted operating input voltage range is 19.2V DC to 28.8V DC.",
        "Maximum steady-state power consumption is 1.8W. Reverse polarity protection tolerates up to -30V DC for 60 seconds.",
        "Section 3.2 Modbus RTU Defaults",
        "Factory default RS-485 communication parameters are baud rate 38400, parity even, 1 stop bit (8E1), and Modbus",
        "slave address 17. Supported baud rates are 9600, 19200, 38400, and 57600. Address range is configurable from 1 to 247.",
        "Engineering reference datasheet TH900-DS rev 2.6 - page 2 of 3.",
      ],
      [
        "Section 4.1 Measurement Accuracy (Page 3 of 3)",
        "Within the compensated temperature window of -10 degrees C to +50 degrees C, the sensor achieves a measurement",
        "accuracy of plus or minus 0.15 degrees C after factory calibration. Outside this window up to +85 degrees C,",
        "maximum permissible error expands linearly to plus or minus 0.35 degrees C.",
        "Section 5.3 Calibration and Warranty",
        "Recommended field calibration interval is every 18 months under normal industrial duty, shortened to 6 months",
        "for food-grade thermal processing. Standard hardware warranty covers manufacturing defects for 42 months from",
        "the invoice ship date; probe tip damage from mechanical impact is excluded.",
        "End of datasheet TH900-DS rev 2.6 - contact applications engineering for custom ranges.",
      ],
    ],
  },
];
