import jsPDF from 'jspdf';
import html2canvas from 'html2canvas';
import pagawanSeal from '../assets/pagawan_seal.png';

/**
 * Exports data to a CSV file.
 */
export const exportToCSV = (
  data: any[],
  headers: { label: string; key: string }[],
  filename: string
) => {
  const csvRows = [];
  
  // Header row
  csvRows.push(headers.map(h => `"${h.label.replace(/"/g, '""')}"`).join(','));
  
  // Data rows
  for (const row of data) {
    const values = headers.map(h => {
      let val = row[h.key];
      if (val === undefined || val === null) {
        val = '';
      } else if (typeof val === 'boolean') {
        val = val ? 'Yes' : 'No';
      } else {
        val = String(val);
      }
      return `"${val.replace(/"/g, '""')}"`;
    });
    csvRows.push(values.join(','));
  }
  
  const csvContent = '\uFEFF' + csvRows.join('\n'); // Add BOM for Excel UTF-8 support
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  
  const link = document.createElement('a');
  link.setAttribute('href', url);
  link.setAttribute('download', `${filename}_${new Date().toISOString().slice(0,10)}.csv`);
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
};

/**
 * Captures an HTML element and exports it as a PDF with Barangay header and logo.
 */
export const exportTableToPDF = async (
  elementId: string,
  title: string,
  filename: string
) => {
  const input = document.getElementById(elementId);
  if (!input) {
    console.error(`Element with id ${elementId} not found.`);
    return;
  }

  try {
    const canvas = await html2canvas(input, {
      scale: 2,
      useCORS: true,
      logging: false,
      backgroundColor: '#ffffff'
    });

    const imgData = canvas.toDataURL('image/png');
    const pdf = new jsPDF('p', 'mm', 'a4');
    
    // Page Dimensions
    const pdfWidth = 210; // A4 Width in mm
    const pdfHeight = 297; // A4 Height in mm

    // Drawing Barangay Pagawan Official Header
    // Add circular logo
    try {
      pdf.addImage(pagawanSeal, 'PNG', 15, 7, 25, 25);
    } catch (e) {
      // Fallback if image isn't loaded/accessible
      pdf.setDrawColor(16, 128, 46); // Primary Green
      pdf.setLineWidth(0.5);
      pdf.circle(27.5, 19.5, 12.5);
      pdf.setFontSize(8);
      pdf.text('SEAL', 23, 20);
    }

    // Header Text
    pdf.setFont('Helvetica', 'normal');
    pdf.setFontSize(8);
    pdf.setTextColor(80, 80, 80);
    pdf.text('Republic of the Philippines', 45, 14);
    pdf.text('Province of Misamis Oriental, Municipality of Manticao', 45, 18);
    
    pdf.setFont('Helvetica', 'bold');
    pdf.setFontSize(12);
    pdf.setTextColor(16, 128, 46); // Primary Green
    pdf.text('BARANGAY PAGAWAN', 45, 23);
    
    pdf.setFont('Helvetica', 'italic');
    pdf.setFontSize(9);
    pdf.setTextColor(39, 76, 10); // Secondary Green
    pdf.text('Office of the Barangay Treasurer - Financial Report', 45, 27);

    // Decorative Line
    pdf.setDrawColor(39, 76, 10);
    pdf.setLineWidth(0.8);
    pdf.line(15, 33, 195, 33);

    // Report Title
    pdf.setFont('Helvetica', 'bold');
    pdf.setFontSize(11);
    pdf.setTextColor(50, 50, 50);
    pdf.text(title.toUpperCase(), 15, 40);
    pdf.setFont('Helvetica', 'normal');
    pdf.setFontSize(8);
    pdf.text(`Date Exported: ${new Date().toLocaleString('en-US', { timeZone: 'Asia/Manila', hour12: true })} PHT`, 15, 44);

    // Table / Canvas Rendering
    const imgWidth = 180; // Margin 15mm on both sides
    const imgHeight = (canvas.height * imgWidth) / canvas.width;
    
    pdf.addImage(imgData, 'PNG', 15, 48, imgWidth, imgHeight);
    
    // Save PDF
    pdf.save(`${filename}_${new Date().toISOString().slice(0,10)}.pdf`);
  } catch (error) {
    console.error('Failed to export PDF:', error);
  }
};
