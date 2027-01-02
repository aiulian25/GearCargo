"""
GearCargo - PDF Report Generation Service
Generates comprehensive vehicle expense reports in PDF format.
"""

import io
import os
import threading
from calendar import monthrange
from datetime import datetime, timedelta, timezone
from decimal import Decimal
import re
from xml.sax.saxutils import escape
from dateutil.relativedelta import relativedelta
from reportlab.lib import colors
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import getSampleStyleSheet, ParagraphStyle
from reportlab.lib.units import inch
from reportlab.platypus import (
    SimpleDocTemplate, Paragraph, Spacer, Table, TableStyle,
    Image, HRFlowable
)
from reportlab.lib.enums import TA_CENTER, TA_RIGHT
from reportlab.pdfbase.pdfmetrics import stringWidth
from flask import current_app

from app.models import (
    FuelEntry, ServiceEntry, RepairEntry,
    TaxEntry, ParkingEntry, InsurancePolicy
)
from app.services.charging_summary import ChargingSummary
from app.services.shared_report import report_cost_note


# Colors
BRAND_COLOR = colors.HexColor('#3B82F6')  # Blue
BRAND_COLOR_LIGHT = colors.HexColor('#EFF6FF')
HEADER_BG = colors.HexColor('#1E3A5F')
TEXT_COLOR = colors.HexColor('#1F2937')
TEXT_MUTED = colors.HexColor('#6B7280')
SUCCESS_COLOR = colors.HexColor('#10B981')
WARNING_COLOR = colors.HexColor('#F59E0B')
DANGER_COLOR = colors.HexColor('#EF4444')
_SHARED_FONT_LOCK = threading.Lock()
# A font pair covering the supported languages (Romanian Ș/ț included). The release image installs it
# (fonts-dejavu-core); Helvetica, the fallback, lacks those letters and printed them as boxes (FIX-275).
REPORT_FONT_DIRECTORY = '/usr/share/fonts/truetype/dejavu'
REPORT_FONT, REPORT_FONT_BOLD = 'ReportSans', 'ReportSansBold'
FALLBACK_FONT, FALLBACK_FONT_BOLD = 'Helvetica', 'Helvetica-Bold'


def report_fonts():
    """(regular, bold) font names for both report renderers, registering the packaged pair once."""
    from pathlib import Path
    from reportlab.pdfbase import pdfmetrics
    from reportlab.pdfbase.ttfonts import TTFont
    directory = Path(REPORT_FONT_DIRECTORY)
    regular, bold = directory / 'DejaVuSans.ttf', directory / 'DejaVuSans-Bold.ttf'
    if not (regular.is_file() and bold.is_file()):
        return FALLBACK_FONT, FALLBACK_FONT_BOLD
    with _SHARED_FONT_LOCK:
        if REPORT_FONT not in pdfmetrics.getRegisteredFontNames():
            pdfmetrics.registerFont(TTFont(REPORT_FONT, str(regular)))
        if REPORT_FONT_BOLD not in pdfmetrics.getRegisteredFontNames():
            pdfmetrics.registerFont(TTFont(REPORT_FONT_BOLD, str(bold)))
    return REPORT_FONT, REPORT_FONT_BOLD


def vehicle_label(vehicle):
    """The name the owner gave the car, with its make and model when they say something more.

    Make and model alone made two Toyota Yaris cars look the same in headings, totals and
    filenames (FIX-277). R4-09: never "None None" for a car known only by its name.
    """
    model = f"{vehicle.make or ''} {vehicle.model or ''}".strip()
    name = (vehicle.name or '').strip()
    if name and model and name.casefold() != model.casefold():
        return f'{name} ({model})'
    return name or model or 'Vehicle'


def report_vehicle_labels(vehicles):
    """Labels for one report, keyed by vehicle ID. Cars that would still read alike are numbered in report order."""
    from collections import Counter
    plain = {vehicle.id: vehicle_label(vehicle) for vehicle in vehicles}
    repeated = {label for label, count in Counter(plain.values()).items() if count > 1}
    seen = Counter()
    labels = {}
    for vehicle in vehicles:
        label = plain[vehicle.id]
        if label in repeated:
            seen[label] += 1
            label = f'{label} #{seen[label]}'
        labels[vehicle.id] = label
    return labels


def get_period_dates(period, year=None, month=None):
    """
    Calculate start and end dates based on period type.
    
    Args:
        period: 'current_month', 'last_month', '3_months', 'year', or 'custom'
        year: Year for custom period
        month: Month for custom period (1-12)
    
    Returns:
        tuple: (start_date, end_date, period_label)
    """
    today = datetime.now(timezone.utc)
    
    if period == 'current_month':
        start_date = today.replace(day=1, hour=0, minute=0, second=0, microsecond=0)
        # End of current month
        if today.month == 12:
            end_date = today.replace(year=today.year + 1, month=1, day=1) - timedelta(days=1)
        else:
            end_date = today.replace(month=today.month + 1, day=1) - timedelta(days=1)
        end_date = end_date.replace(hour=23, minute=59, second=59)
        period_label = today.strftime('%B %Y')
        
    elif period == 'last_month':
        first_of_current = today.replace(day=1)
        end_date = first_of_current - timedelta(days=1)
        end_date = end_date.replace(hour=23, minute=59, second=59)
        start_date = end_date.replace(day=1, hour=0, minute=0, second=0, microsecond=0)
        period_label = start_date.strftime('%B %Y')
        
    elif period == '3_months':
        end_date = today.replace(hour=23, minute=59, second=59)
        start_date = today - relativedelta(months=3)
        start_date = start_date.replace(day=1, hour=0, minute=0, second=0, microsecond=0)
        period_label = f"{start_date.strftime('%B %Y')} - {end_date.strftime('%B %Y')}"
        
    elif period == 'year':
        if year:
            start_date = datetime(year, 1, 1, 0, 0, 0)
            end_date = datetime(year, 12, 31, 23, 59, 59)
            period_label = str(year)
        else:
            start_date = today.replace(month=1, day=1, hour=0, minute=0, second=0, microsecond=0)
            end_date = today.replace(month=12, day=31, hour=23, minute=59, second=59)
            period_label = str(today.year)
            
    elif period == 'custom' and year and month:
        start_date = datetime(year, month, 1, 0, 0, 0)
        end_date = datetime(year, month, monthrange(year, month)[1], 23, 59, 59)
        period_label = start_date.strftime('%B %Y')
        
    else:
        # Default to current month
        start_date = today.replace(day=1, hour=0, minute=0, second=0, microsecond=0)
        if today.month == 12:
            end_date = today.replace(year=today.year + 1, month=1, day=1) - timedelta(days=1)
        else:
            end_date = today.replace(month=today.month + 1, day=1) - timedelta(days=1)
        end_date = end_date.replace(hour=23, minute=59, second=59)
        period_label = today.strftime('%B %Y')
    
    return start_date, end_date, period_label


_METER_NAMES = {'charger': 'Charger output', 'supply': 'Supply meter', 'unknown': 'Meter unknown'}
_CHARGING_WIDTHS = (1, 3, 1.3, 1.25)
_CHARGING_DETAIL_WIDTH = _CHARGING_WIDTHS[1] * inch - 12  # 6 pt padding on each side


def _charge_cell(description, style):
    # Table strings respect explicit line breaks and are cheap to paginate.
    # Fall back to escaped rich text only when a source line itself needs wrapping.
    lines = description.splitlines()
    widths = [stringWidth(line, style.fontName, style.fontSize) for line in lines]
    if max(widths) > _CHARGING_DETAIL_WIDTH:
        return Paragraph(escape(description).replace('\n', '<br/>'), style)
    if len(lines) > 2 and lines[-2].startswith('Fixed fee'):
        combined = ' · '.join(lines[-2:])
        if stringWidth(combined, style.fontName, style.fontSize) <= _CHARGING_DETAIL_WIDTH:
            lines[-2:] = [combined]
    return '\n'.join(lines)


def _charge_description(entry, row):
    """Display stored quantities and prices, never recompute a bill from its tariff."""
    location = {'home': 'Home', 'public': 'Public', 'unknown': 'Location unknown'}[entry.location_type]
    if entry.energy_kwh is None:
        energy = 'Energy unknown'
    else:
        basis = _METER_NAMES[entry.measurement_point] if entry.energy_basis == 'metered' else 'Estimated'
        energy = f'{entry.energy_kwh:.3f} kWh ({basis})'
    code = row.currency or 'unknown currency'
    lines = [f'{location} · {energy}']
    if entry.tariff_per_kwh is not None:
        lines.append(f'Tariff {entry.tariff_per_kwh:.6f} {code}/kWh')
    if entry.fixed_fee:
        lines.append(f'Fixed fee {entry.fixed_fee:.2f} {code}')
    if row.amount is None:
        lines.append('Cost unknown')
    else:
        basis = 'Billed' if entry.cost_basis == 'billed' else 'Calculated'
        lines.append(f'{basis} {row.amount:.2f} {code}')
    return '\n'.join(lines)


def _charging_totals(summary):
    """Owner-only energy totals and source fees alongside the separate expense subtotal."""
    parts = [f'{label} {summary.metered[point]:.3f} kWh' for point, label in _METER_NAMES.items()
             if point in summary.metered]
    if summary.estimated:
        parts.append(f'Estimated {summary.estimated:.3f} kWh')
    if summary.unknown:
        parts.append(f'Sessions with unknown energy {summary.unknown}')
    if summary.fees:
        fees = ', '.join(f"{item['amount']} {item['currency'] or 'unknown currency'}"
                         for item in summary.to_dict()['fixed_fees'])
        parts.append(f'Recorded fixed fees {fees} (for reference only)')
    return ' · '.join(parts)


def get_vehicle_entries(vehicle, start_date, end_date, currency='EUR', rates=None, *, fleet_charging=None):
    """Detailed private rows from the same dated ledger used by JSON totals."""
    from app.services.expense_ledger import CATEGORIES, load_expenses, aggregate, convert
    rows = load_expenses([vehicle.id], start_date, end_date)
    if rates is None:
        rates = {}
    ledger = aggregate(rows, currency, rates, start_date, end_date)
    result = {key: [] for key in CATEGORIES}
    result['totals'] = {**ledger['totals'], 'converted': ledger['converted'],
                        'fx_applied': ledger['fx_applied']}
    result['ledger'] = ledger
    charging = ChargingSummary()
    for row in rows:
        entry = row.source
        amount = convert(row.amount, row.currency, currency, rates) if row.amount is not None else None
        if row.category == 'fuel' and entry.pending_electric:
            description = 'Electric label, quantity awaiting review'
        elif row.category == 'fuel':
            parts = []
            if entry.liters is not None:
                parts.append(f'{entry.liters:.2f}L')
            if entry.price_per_liter is not None:
                # The price keeps its three stored places, and names a currency only when the fill has
                # one: the viewer's currency used to be printed for a fill restored without one (FIX-274).
                price = f'{entry.price_per_liter:.3f}'
                parts.append(f'{price} {entry.currency}/L' if entry.currency else f'{price}/L')
            description = ' @ '.join(parts) or '-'
        elif row.category == 'charging':
            description = _charge_description(entry, row)
            charging.add(entry)
            if fleet_charging is not None:
                fleet_charging.add(entry)
        elif row.category == 'insurance':
            description = f'{entry.provider} - {entry.policy_type or "Policy"} (scheduled estimate)'
        else:
            description = (getattr(entry, 'service_type', None) or
                getattr(entry, 'tax_type', None) or getattr(entry, 'location', None) or
                entry.description or entry.title or row.category)
            if row.category in ('service', 'tax'):
                description = description.replace('_', ' ')
        if row.category != 'charging':
            if amount is None and row.amount is not None:
                description += f' ({row.amount:.2f} {row.currency or "unknown currency"}; rate unavailable)'
            elif row.currency != currency and row.amount:
                description += f' ({row.amount:.2f} {row.currency})'
        odometer = getattr(entry, 'odometer', None)
        result[row.category].append({'date': row.date.strftime('%d/%m/%Y'),
            'description': description, 'amount': float(amount) if amount is not None else None,
            'unpriced': row.amount is None,
            'currency_unknown': row.amount is not None and not row.currency,
            'odometer': f'{odometer:,} {vehicle.distance_unit or ""}'.strip() if odometer is not None else '-'})
    if result['charging']:
        result['charging_totals'] = _charging_totals(charging)
    return result


def _amount_cell(entry):
    """The amount column. Why an amount is missing is said here, where the width cannot cut it off."""
    if entry['amount'] is not None:
        return f"{entry['amount']:,.2f}"
    if entry['unpriced']:
        return 'Unknown'
    if entry.get('currency_unknown'):
        return 'Currency unknown'
    return 'Excluded (FX)'


def create_header_footer(canvas, doc, report_data):
    """Add header and footer to each page."""
    canvas.saveState()
    
    # Header - Logo and title (already handled in document flow for first page)
    # Just add page numbers in footer
    
    # Footer
    page_num = canvas.getPageNumber()
    footer_text = f"Page {page_num}"
    canvas.setFont(report_fonts()[0], 9)
    canvas.setFillColor(TEXT_MUTED)
    canvas.drawCentredString(doc.width / 2 + doc.leftMargin, 0.5 * inch, footer_text)
    
    canvas.restoreState()


def generate_pdf_report(user, vehicles, period, year=None, month=None):
    """
    Generate a comprehensive PDF report for vehicle expenses.

    The report is in English whatever the account language, and is made of
    tables and totals; it has no charts.
    
    Args:
        user: Current user object
        vehicles: List of vehicle objects or 'all'
        period: Time period ('current_month', 'last_month', '3_months', 'year', 'custom')
        year: Year for 'year' or 'custom' period
        month: Month for 'custom' period
    
    Returns:
        BytesIO buffer containing the PDF
    """
    # Get period dates
    start_date, end_date, period_label = get_period_dates(period, year, month)
    
    # Get currency from user preferences or default
    currency = (getattr(user, 'currency', None) or 'GBP').upper()

    # F1: fetch EUR-based rates once so every entry amount is converted into the
    # report currency before it is summed. Guarded so PDF generation never fails
    # just because rates are unavailable (affected amounts are excluded and flagged).
    rates = None
    try:
        from flask import current_app
        from app.services.currency import get_rates_cached
        rates = get_rates_cached(current_app._get_current_object())
    except Exception:
        rates = None

    # Create buffer
    buffer = io.BytesIO()
    
    # Create document
    doc = SimpleDocTemplate(
        buffer,
        pagesize=A4,
        rightMargin=0.75 * inch,
        leftMargin=0.75 * inch,
        topMargin=0.75 * inch,
        bottomMargin=0.75 * inch
    )
    
    # Styles. Every style and table cell uses the report fonts, so names in any supported language print whole.
    font, bold = report_fonts()
    styles = getSampleStyleSheet()
    
    # Custom styles
    title_style = ParagraphStyle(
        'CustomTitle',
        parent=styles['Heading1'],
        fontName=bold,
        fontSize=24,
        textColor=HEADER_BG,
        spaceAfter=6,
        alignment=TA_CENTER
    )
    
    subtitle_style = ParagraphStyle(
        'CustomSubtitle',
        parent=styles['Normal'],
        fontName=font,
        fontSize=12,
        textColor=TEXT_MUTED,
        spaceAfter=20,
        alignment=TA_CENTER
    )
    
    section_title_style = ParagraphStyle(
        'SectionTitle',
        parent=styles['Heading2'],
        fontName=bold,
        fontSize=14,
        textColor=BRAND_COLOR,
        spaceBefore=20,
        spaceAfter=10,
        borderPadding=5,
        keepWithNext=True
    )
    
    vehicle_title_style = ParagraphStyle(
        'VehicleTitle',
        parent=styles['Heading2'],
        fontName=bold,
        fontSize=16,
        textColor=HEADER_BG,
        spaceBefore=25,
        spaceAfter=10
    )
    
    normal_style = ParagraphStyle(
        'CustomNormal',
        parent=styles['Normal'],
        fontName=font,
        fontSize=10,
        textColor=TEXT_COLOR
    )
    
    footer_style = ParagraphStyle(
        'FooterStyle',
        parent=styles['Normal'],
        fontName=font,
        fontSize=10,
        textColor=TEXT_MUTED,
        alignment=TA_CENTER,
        spaceBefore=30
    )
    
    thank_you_style = ParagraphStyle(
        'ThankYou',
        parent=styles['Normal'],
        fontName=font,
        fontSize=11,
        textColor=BRAND_COLOR,
        alignment=TA_CENTER,
        spaceBefore=40,
        spaceAfter=10
    )
    
    # Build document elements
    elements = []
    
    # ===== HEADER SECTION =====
    # The app mark. The old lookup joined root_path (the `app` package) with
    # `static`, but static sits beside it — the path never matched, so every
    # report silently rendered without a logo.
    from app.utils.branding import app_mark_path

    logo_paths = [path for path in
                  (app_mark_path('logo.png'), app_mark_path('logo-192.png'))
                  if path]
    
    logo_found = False
    for logo_path in logo_paths:
        try:
            if os.path.exists(logo_path):
                logo = Image(logo_path, width=1.2*inch, height=1.2*inch)
                logo.hAlign = 'CENTER'
                elements.append(logo)
                logo_found = True
                break
        except Exception as e:
            current_app.logger.warning(f"Failed to load logo from {logo_path}: {e}")
            continue
    
    if not logo_found:
        # Use styled text as fallback
        elements.append(Spacer(1, 0.2*inch))
    
    # App name
    elements.append(Paragraph("GearCargo", title_style))
    elements.append(Paragraph("Vehicle Expense Report", subtitle_style))
    
    # Horizontal line
    elements.append(HRFlowable(
        width="100%",
        thickness=2,
        color=BRAND_COLOR,
        spaceBefore=5,
        spaceAfter=15
    ))
    
    # Report info box
    generated_date = datetime.now(timezone.utc).strftime('%d %B %Y at %H:%M')
    
    # Build vehicle names list
    labels = report_vehicle_labels(vehicles or [])
    if isinstance(vehicles, list) and len(vehicles) > 0:
        vehicle_names = ', '.join([labels[v.id] + (f" ({v.license_plate})" if v.license_plate else '') for v in vehicles])
        vehicle_count = len(vehicles)
    else:
        vehicle_names = "All Vehicles"
        vehicle_count = 0
    
    info_data = [
        ['Report Period:', period_label],
        ['Generated:', generated_date],
        ['Vehicles:', vehicle_names if len(vehicle_names) < 60 else f"{vehicle_count} vehicles"],
        ['Prepared for:', user.email or user.username or 'User']
    ]
    
    info_table = Table(info_data, colWidths=[1.5*inch, 4.5*inch])
    info_table.setStyle(TableStyle([
        ('FONT', (0, 0), (0, -1), bold, 10),
        ('FONT', (1, 0), (1, -1), font, 10),
        ('TEXTCOLOR', (0, 0), (-1, -1), TEXT_COLOR),
        ('ALIGN', (0, 0), (0, -1), 'RIGHT'),
        ('ALIGN', (1, 0), (1, -1), 'LEFT'),
        ('VALIGN', (0, 0), (-1, -1), 'MIDDLE'),
        ('BOTTOMPADDING', (0, 0), (-1, -1), 8),
        ('TOPPADDING', (0, 0), (-1, -1), 8),
    ]))
    elements.append(info_table)
    elements.append(Spacer(1, 0.3*inch))
    
    from app.services.expense_ledger import BASIS_LABEL, CATEGORIES
    from app.utils.timeutils import utc_today
    elements.append(Paragraph(BASIS_LABEL, normal_style))
    elements.append(Paragraph(f'As of {utc_today().isoformat()}.', normal_style))

    # ===== VEHICLE SECTIONS =====
    grand_totals = dict.fromkeys((*CATEGORIES, 'grand_total'), Decimal(0))
    has_charging = False
    fleet_charging = ChargingSummary() if len(vehicles) > 1 else None
    charging_style = ParagraphStyle('ChargingDetails', parent=normal_style, fontSize=9, leading=11)
    # Table text wraps within its column. Descriptions were cut at 40 characters and still ran into
    # the odometer column, and a long vehicle name pushed its total off the page (FIX-276).
    cell_style = ParagraphStyle('Cell', parent=normal_style, fontSize=9, leading=11, splitLongWords=True)
    number_style = ParagraphStyle('NumberCell', parent=cell_style, alignment=TA_RIGHT)
    centred_style = ParagraphStyle('CentredCell', parent=cell_style, alignment=TA_CENTER)
    total_label_style = ParagraphStyle('TotalLabel', parent=normal_style, fontName=bold, fontSize=11, leading=14,
                                       textColor=HEADER_BG, alignment=TA_RIGHT, splitLongWords=True)
    total_amount_style = ParagraphStyle('TotalAmount', parent=total_label_style, textColor=SUCCESS_COLOR)

    def cell(text, style=cell_style):
        return Paragraph(escape(str(text)), style)
    
    summary_notes = []
    for vehicle in vehicles:
        # Vehicle header
        vehicle_name = labels[vehicle.id]
        if vehicle.year:
            vehicle_name += f" ({vehicle.year})"
        if vehicle.license_plate:
            vehicle_name += f" - {vehicle.license_plate}"
        
        # Finding acf_6508c689: owner-typed text, never ReportLab markup; an <img> in it made the server fetch its src.
        elements.append(Paragraph(escape(vehicle_name), vehicle_title_style))
        
        # Get entries for this vehicle
        entries = get_vehicle_entries(vehicle, start_date, end_date, currency, rates, fleet_charging=fleet_charging)
        
        has_charging |= bool(entries['charging'])
        note = report_cost_note(entries['ledger']['rate_status'], entries['ledger'].get('unpriced_count', 0))
        if note:
            elements.append(Paragraph(note, normal_style))
            if note not in summary_notes:
                summary_notes.append(note)

        # Add to grand totals
        for key in grand_totals:
            grand_totals[key] += Decimal(str(entries['totals'][key]))
        
        # Categories to display
        categories = [
            ('fuel', 'Fuel Entries', ['Date', 'Description', 'Odometer', 'Amount']),
            ('charging', 'Charging', ['Date', 'Description', 'Odometer', 'Amount']),
            ('service', 'Service & Maintenance', ['Date', 'Service Type', 'Odometer', 'Cost']),
            ('repair', 'Repairs', ['Date', 'Description', 'Odometer', 'Cost']),
            ('tax', 'Road Tax', ['Date', 'Tax Type', '-', 'Amount']),
            ('parking', 'Parking', ['Date', 'Location', '-', 'Cost']),
            ('consumable', 'Consumables', ['Date', 'Description', 'Odometer', 'Cost']),
            ('insurance', 'Insurance (scheduled estimates)', ['Date', 'Provider / Policy', '-', 'Premium']),
        ]
        
        has_entries = False
        
        for cat_key, cat_title, headers in categories:
            if entries[cat_key]:
                has_entries = True
                elements.append(Paragraph(cat_title, section_title_style))
                
                # Build table data
                charging = cat_key == 'charging'
                if charging:
                    elements.append(Paragraph(escape(entries['charging_totals']), normal_style))
                    elements.append(Spacer(1, 6))
                detail = 'Session and original price' if charging else 'Description'
                table_data = [['Date', detail, 'Odometer', f'Amount ({currency})']]
                for entry in entries[cat_key]:
                    description = entry['description']
                    description = _charge_cell(description, charging_style) if charging else cell(description)
                    table_data.append([
                        entry['date'],
                        description,
                        cell(entry['odometer'], centred_style),
                        cell(_amount_cell(entry), number_style),
                    ])
                
                # Category subtotal
                table_data.append(['', '', 'Subtotal:', f"{entries['totals'][cat_key]:,.2f}"])
                
                # Create table
                widths = _CHARGING_WIDTHS if charging else (1.1, 3, 1, 1.1)
                padding = 3 if charging else 6
                cat_table = Table(table_data, colWidths=[w*inch for w in widths], repeatRows=1)
                cat_table.setStyle(TableStyle([
                    # Header row
                    ('BACKGROUND', (0, 0), (-1, 0), BRAND_COLOR),
                    ('TEXTCOLOR', (0, 0), (-1, 0), colors.white),
                    ('FONT', (0, 0), (-1, 0), bold, 9),
                    ('ALIGN', (0, 0), (-1, 0), 'CENTER'),
                    
                    # Data rows
                    ('FONT', (0, 1), (-1, -2), font, 9),
                    ('VALIGN', (0, 1), (-1, -2), 'MIDDLE' if charging else 'BOTTOM'),
                    ('TEXTCOLOR', (0, 1), (-1, -2), TEXT_COLOR),
                    ('ALIGN', (0, 1), (0, -1), 'LEFT'),
                    ('ALIGN', (-1, 1), (-1, -1), 'RIGHT'),
                    ('ALIGN', (-2, 1), (-2, -1), 'CENTER'),
                    
                    # Subtotal row
                    ('FONT', (0, -1), (-1, -1), bold, 9),
                    ('BACKGROUND', (0, -1), (-1, -1), BRAND_COLOR_LIGHT),
                    ('TEXTCOLOR', (-2, -1), (-1, -1), BRAND_COLOR),
                    
                    # Grid
                    ('GRID', (0, 0), (-1, -1), 0.5, colors.Color(0.9, 0.9, 0.9)),
                    ('LINEBELOW', (0, 0), (-1, 0), 1, BRAND_COLOR),
                    
                    # Padding
                    ('TOPPADDING', (0, 0), (-1, -1), padding),
                    ('BOTTOMPADDING', (0, 0), (-1, -1), padding),
                    ('LEFTPADDING', (0, 0), (-1, -1), 6),
                    ('RIGHTPADDING', (0, 0), (-1, -1), 6),
                    
                    # Alternate row colors
                    *[('BACKGROUND', (0, i), (-1, i), colors.Color(0.98, 0.98, 0.98)) 
                      for i in range(2, len(table_data)-1, 2)]
                ]))
                elements.append(cat_table)
                elements.append(Spacer(1, 0.15*inch))
        
        if not has_entries:
            elements.append(Paragraph(
                "No entries recorded for this period.",
                ParagraphStyle('NoData', parent=normal_style, textColor=TEXT_MUTED, fontStyle='italic')
            ))
        
        # Vehicle total
        elements.append(Spacer(1, 0.1*inch))
        vehicle_total_data = [[
            Paragraph(escape(f"Total for {labels[vehicle.id]}:"), total_label_style),
            Paragraph(escape(f"{entries['totals']['grand_total']:,.2f} {currency}"), total_amount_style),
        ]]
        vehicle_total_table = Table(vehicle_total_data, colWidths=[4.5*inch, 1.7*inch])
        vehicle_total_table.setStyle(TableStyle([
            ('FONT', (0, 0), (-1, -1), bold, 11),
            ('TEXTCOLOR', (0, 0), (0, 0), HEADER_BG),
            ('TEXTCOLOR', (1, 0), (1, 0), SUCCESS_COLOR),
            ('ALIGN', (0, 0), (0, 0), 'RIGHT'),
            ('ALIGN', (1, 0), (1, 0), 'RIGHT'),
            ('BACKGROUND', (0, 0), (-1, -1), BRAND_COLOR_LIGHT),
            ('TOPPADDING', (0, 0), (-1, -1), 10),
            ('BOTTOMPADDING', (0, 0), (-1, -1), 10),
            ('LEFTPADDING', (0, 0), (-1, -1), 10),
            ('RIGHTPADDING', (0, 0), (-1, -1), 10),
        ]))
        elements.append(vehicle_total_table)
        elements.append(Spacer(1, 0.3*inch))
    
    # ===== SUMMARY SECTION (if multiple vehicles) =====
    if len(vehicles) > 1:
        elements.append(HRFlowable(
            width="100%",
            thickness=1,
            color=BRAND_COLOR,
            spaceBefore=20,
            spaceAfter=20
        ))
        
        elements.append(Paragraph("Summary - All Vehicles", vehicle_title_style))
        for note in summary_notes:
            elements.append(Paragraph(note, normal_style))
        if has_charging:
            elements.append(Paragraph(escape(_charging_totals(fleet_charging)), normal_style))
            elements.append(Spacer(1, 6))
        
        summary_data = [
            ['Category', f'Total ({currency})'],
            ['Fuel', f"{grand_totals['fuel']:,.2f}"],
            *([['Charging', f"{grand_totals['charging']:,.2f}"]] if has_charging else []),
            ['Service & Maintenance', f"{grand_totals['service']:,.2f}"],
            ['Repairs', f"{grand_totals['repair']:,.2f}"],
            ['Road Tax', f"{grand_totals['tax']:,.2f}"],
            ['Parking', f"{grand_totals['parking']:,.2f}"],
            ['Consumables', f"{grand_totals['consumable']:,.2f}"],
            ['Insurance (scheduled estimates)', f"{grand_totals['insurance']:,.2f}"],
            ['GRAND TOTAL', f"{grand_totals['grand_total']:,.2f}"],
        ]
        
        summary_table = Table(summary_data, colWidths=[4*inch, 2.2*inch])
        summary_table.setStyle(TableStyle([
            # Header
            ('BACKGROUND', (0, 0), (-1, 0), HEADER_BG),
            ('TEXTCOLOR', (0, 0), (-1, 0), colors.white),
            ('FONT', (0, 0), (-1, 0), bold, 10),
            ('ALIGN', (0, 0), (-1, 0), 'CENTER'),
            
            # Data rows
            ('FONT', (0, 1), (-1, -2), font, 10),
            ('TEXTCOLOR', (0, 1), (-1, -2), TEXT_COLOR),
            ('ALIGN', (0, 1), (0, -1), 'LEFT'),
            ('ALIGN', (1, 1), (1, -1), 'RIGHT'),
            
            # Grand total row
            ('FONT', (0, -1), (-1, -1), bold, 12),
            ('BACKGROUND', (0, -1), (-1, -1), BRAND_COLOR),
            ('TEXTCOLOR', (0, -1), (-1, -1), colors.white),
            
            # Grid
            ('GRID', (0, 0), (-1, -1), 0.5, colors.Color(0.9, 0.9, 0.9)),
            ('LINEBELOW', (0, -2), (-1, -2), 1, BRAND_COLOR),
            
            # Padding
            ('TOPPADDING', (0, 0), (-1, -1), 8),
            ('BOTTOMPADDING', (0, 0), (-1, -1), 8),
            ('LEFTPADDING', (0, 0), (-1, -1), 10),
            ('RIGHTPADDING', (0, 0), (-1, -1), 10),
            
            # Alternate row colors
            *[('BACKGROUND', (0, i), (-1, i), colors.Color(0.98, 0.98, 0.98)) 
              for i in range(2, len(summary_data)-1, 2)]
        ]))
        elements.append(summary_table)
    
    # ===== FOOTER / THANK YOU NOTE =====
    elements.append(Spacer(1, 0.5*inch))
    elements.append(HRFlowable(
        width="60%",
        thickness=1,
        color=TEXT_MUTED,
        spaceBefore=20,
        spaceAfter=20
    ))
    
    thank_you_text = """
    Thank you for choosing GearCargo!<br/>
    <font size="9" color="#6B7280">
    Your trusted companion for vehicle expense tracking and management.<br/>
    This report was automatically generated. For questions or support, visit our app.
    </font>
    """
    elements.append(Paragraph(thank_you_text, thank_you_style))
    
    # Generation timestamp
    elements.append(Paragraph(
        f"Generated on {generated_date}",
        ParagraphStyle('Timestamp', parent=footer_style, fontSize=8)
    ))
    
    # Build PDF
    doc.build(elements, onFirstPage=lambda canvas, doc: create_header_footer(canvas, doc, None),
              onLaterPages=lambda canvas, doc: create_header_footer(canvas, doc, None))
    
    # Reset buffer position
    buffer.seek(0)
    
    return buffer


def get_report_filename(vehicles, period, year=None, month=None):
    """Generate a descriptive filename for the report."""
    timestamp = datetime.now(timezone.utc).strftime('%Y%m%d')
    
    if len(vehicles) == 1:
        # Only letters, digits, dashes and underscores: an owner's name can hold anything.
        vehicle_part = re.sub(r'[^\w-]+', '_', vehicle_label(vehicles[0])).strip('_') or 'Vehicle'
    else:
        vehicle_part = f"{len(vehicles)}_vehicles"
    
    period_part = period.replace('_', '-')
    if year:
        period_part += f"_{year}"
    if month:
        period_part += f"_{month:02d}"
    
    return f"GearCargo_Report_{vehicle_part}_{period_part}_{timestamp}.pdf"


def get_shared_report_filename(report):
    """Public filenames contain dates only, never labels, identities or tokens."""
    from app.services.shared_report import SharedReport
    if not isinstance(report, SharedReport):
        raise TypeError('Public PDF requires a SharedReport')
    return f'GearCargo_Shared_Report_{report.start_date}_{report.end_date}.pdf'


def generate_shared_pdf_report(report):
    """Render only the same allowlisted values returned by public JSON.

    Intentionally separate from generate_pdf_report: no user/vehicle ORM object,
    entry accessor, private header, attachment or owner filename is available.
    """
    from app.services.shared_report import SharedReport, SHARED_CATEGORIES

    if not isinstance(report, SharedReport):
        raise TypeError('Public PDF requires a SharedReport')

    font, bold = report_fonts()

    buffer = io.BytesIO()
    doc = SimpleDocTemplate(buffer, pagesize=A4, leftMargin=48, rightMargin=48,
                            topMargin=44, bottomMargin=52,
                            title='Shared Expense Report', author='GearCargo',
                            subject='Aggregate vehicle expense summary',
                            creator='GearCargo public report renderer', keywords='')
    styles = getSampleStyleSheet()
    body = ParagraphStyle('SharedBody', parent=styles['BodyText'], fontName=font,
                          fontSize=9, leading=14, textColor=TEXT_COLOR,
                          splitLongWords=True)
    title = ParagraphStyle('SharedTitle', parent=body, fontName=bold,
                           fontSize=22, leading=28, textColor=HEADER_BG, spaceAfter=12)
    heading = ParagraphStyle('SharedHeading', parent=body, fontName=bold,
                             fontSize=12, leading=17, spaceBefore=14, spaceAfter=8)
    small = ParagraphStyle('SharedSmall', parent=body, fontSize=8, leading=12,
                           textColor=TEXT_MUTED)

    def paragraph(value, style=body):
        # Labels/names are deliberately public free text, never ReportLab XML.
        return Paragraph(escape('' if value is None else str(value)), style)

    def table(rows, widths):
        result = Table(rows, colWidths=widths, repeatRows=1, hAlign='LEFT')
        result.setStyle(TableStyle([
            ('BACKGROUND', (0, 0), (-1, 0), BRAND_COLOR_LIGHT),
            ('VALIGN', (0, 0), (-1, -1), 'TOP'),
            ('LINEBELOW', (0, 0), (-1, 0), .6, BRAND_COLOR),
            ('LINEBELOW', (0, 1), (-1, -1), .3, colors.HexColor('#E5E7EB')),
            ('LEFTPADDING', (0, 0), (-1, -1), 9),
            ('RIGHTPADDING', (0, 0), (-1, -1), 9),
            ('TOPPADDING', (0, 0), (-1, -1), 8),
            ('BOTTOMPADDING', (0, 0), (-1, -1), 8),
        ]))
        return result

    elements = [paragraph(report.app_name, small), paragraph(report.label or 'Expense Report', title),
                paragraph('Read-only shared report', small),
                HRFlowable(width='100%', thickness=1.5, color=BRAND_COLOR, spaceBefore=10, spaceAfter=12),
                paragraph(report.period_label),
                paragraph(f'{report.start_date} - {report.end_date}', small),
                paragraph(f'{report.entry_counts["total"]} entries | {len(report.vehicles)} vehicle(s)', small),
                paragraph(report.basis_label, small),
                paragraph(f'As of {report.as_of}.', small),
                paragraph('Expense totals', heading)]
    category_titles = {'fuel': 'Fuel', 'charging': 'Charging', 'service': 'Service', 'repair': 'Repairs',
                       'tax': 'Tax', 'parking': 'Parking', 'consumable': 'Consumables', 'insurance': 'Insurance (estimate)'}
    rows = [[paragraph('Category'), paragraph('Entries'), paragraph(f'Amount ({report.currency})')]]
    for key in SHARED_CATEGORIES:
        if key == 'charging' and not report.entry_counts[key]:
            continue
        rows.append([paragraph(category_titles[key]), paragraph(report.entry_counts[key]),
                     paragraph(f'{report.totals[key]:,.2f}')])
    rows.append([paragraph('Grand total'), paragraph(report.entry_counts['total']),
                 paragraph(f'{report.totals["grand_total"]:,.2f}')])
    elements.append(table(rows, [doc.width * .47, doc.width * .18, doc.width * .35]))
    note = report_cost_note(report.rate_status, report.unpriced_count)
    if note:
        elements.append(paragraph(note, small))
    elements.append(paragraph('Vehicles', heading))
    rows = [[paragraph('Name'), paragraph('Make'), paragraph('Model')]]
    rows.extend([[paragraph(v.name), paragraph(v.make or '-'), paragraph(v.model or '-')]
                 for v in report.vehicles])
    elements.append(table(rows, [doc.width * .5, doc.width * .25, doc.width * .25]))
    elements += [Spacer(1, 16),
                 paragraph('This page and PDF share only vehicle names, makes/models, report dates, category totals and counts. Owner identity, plates, VINs, notes and attachments are excluded.', small),
                 paragraph('Names and report labels are shared as written. Downloaded copies cannot be recalled by revoking the link.', small)]
    if report.expires_at:
        elements.append(paragraph(f'Link expires: {report.expires_at}', small))

    def footer(canvas, document):
        canvas.saveState()
        canvas.setFont(font, 8)
        canvas.setFillColor(TEXT_MUTED)
        canvas.drawString(document.leftMargin, 28, 'Read-only shared report')
        canvas.drawRightString(A4[0] - document.rightMargin, 28, f'Page {canvas.getPageNumber()}')
        canvas.restoreState()

    doc.build(elements, onFirstPage=footer, onLaterPages=footer)
    buffer.seek(0)
    return buffer
