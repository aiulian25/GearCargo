"""
GearCargo - Vehicle Model
"""

from datetime import datetime
from app.utils.timeutils import utc_naive_now, isoformat_utc
from app import db
from app.utils.revisions import next_revision


class Vehicle(db.Model):
    """Vehicle model for tracking cars/motorcycles/etc."""
    
    __tablename__ = 'vehicles'
    
    id = db.Column(db.Integer, primary_key=True)
    revision = db.Column(db.BigInteger, nullable=False, default=1, server_default="1")
    __mapper_args__ = {"version_id_col": revision, "version_id_generator": next_revision}
    user_id = db.Column(db.Integer, db.ForeignKey('users.id'), nullable=False, index=True)
    
    # Identification
    name = db.Column(db.String(100), nullable=False)  # Friendly name
    make = db.Column(db.String(50))
    model = db.Column(db.String(50))
    year = db.Column(db.Integer)
    # R1: unique PER USER, not instance-wide — the same car legitimately appears
    # in two accounts (sold between users, spouse accounts), and a global
    # constraint also let one user probe whether a VIN exists in another's
    # garage. NULLs compare distinct, so multiple blank VINs stay legal.
    vin = db.Column(db.String(17), index=True)
    license_plate = db.Column(db.String(20))
    
    # Technical specs
    fuel_type = db.Column(db.String(20), default='petrol')  # petrol, diesel, electric, hybrid
    tank_capacity = db.Column(db.Numeric(5, 1))  # litres (F22)
    engine_cc = db.Column(db.Integer)
    transmission = db.Column(db.String(20))  # manual, automatic
    drivetrain = db.Column(db.String(10))  # fwd, rwd, awd
    color = db.Column(db.String(30))
    
    # Dimensions
    vehicle_weight_kg = db.Column(db.Integer)
    vehicle_height_cm = db.Column(db.Integer)
    vehicle_length_cm = db.Column(db.Integer)
    vehicle_width_cm = db.Column(db.Integer)
    
    # Mileage
    current_mileage = db.Column(db.Integer, default=0)
    distance_unit = db.Column(db.String(10), default='km')  # km or miles
    
    # Financial
    purchase_date = db.Column(db.Date)
    purchase_price = db.Column(db.Numeric(12, 2))
    purchase_currency = db.Column(db.String(3), nullable=True)
    monthly_budget = db.Column(db.Numeric(10, 2))
    
    # Analytics (computed)
    avg_trip_distance = db.Column(db.Float)
    city_driving_percentage = db.Column(db.Integer)
    highway_driving_percentage = db.Column(db.Integer)
    cost_per_km = db.Column(db.Float)
    avg_fuel_efficiency = db.Column(db.Float)  # L/100km or kWh/100km
    maintenance_score = db.Column(db.Integer)  # 0-100
    # F30 — cached from the /health endpoint's overall_score (view-driven).
    health_score = db.Column(db.Integer)  # 0-100
    health_computed_at = db.Column(db.DateTime)
    # Sparse map of component to a distance in this vehicle's unit or "disabled".
    # Missing keys inherit the original defaults. NULL resets the whole map.
    maintenance_intervals = db.Column(db.JSON)
    
    # Status
    archived = db.Column(db.Boolean, default=False)
    archived_at = db.Column(db.DateTime)
    
    # Display order for dashboard (user-customizable)
    display_order = db.Column(db.Integer, default=0)
    
    # Image
    photo = db.Column(db.String(255))
    
    # Timestamps
    created_at = db.Column(db.DateTime, default=utc_naive_now)
    updated_at = db.Column(db.DateTime, default=utc_naive_now, onupdate=utc_naive_now)
    
    # Relationships
    fuel_entries = db.relationship('FuelEntry', backref='vehicle', lazy='dynamic', cascade='all, delete-orphan')
    charging_entries = db.relationship('ChargingEntry', backref='vehicle', lazy='dynamic', cascade='all, delete-orphan')
    service_entries = db.relationship('ServiceEntry', backref='vehicle', lazy='dynamic', cascade='all, delete-orphan')
    repair_entries = db.relationship('RepairEntry', backref='vehicle', lazy='dynamic', cascade='all, delete-orphan')
    tax_entries = db.relationship('TaxEntry', backref='vehicle', lazy='dynamic', cascade='all, delete-orphan')
    parking_entries = db.relationship('ParkingEntry', backref='vehicle', lazy='dynamic', cascade='all, delete-orphan')
    reminders = db.relationship('Reminder', backref='vehicle', lazy='dynamic', cascade='all, delete-orphan')
    attachments = db.relationship('Attachment', backref='vehicle', lazy='dynamic', cascade='all, delete-orphan')
    insurance_policies = db.relationship('InsurancePolicy', backref='vehicle', lazy='dynamic', cascade='all, delete-orphan')
    consumable_entries = db.relationship('ConsumableEntry', backref='vehicle', lazy='dynamic', cascade='all, delete-orphan')
    todos = db.relationship('Todo', backref='vehicle', lazy='dynamic', cascade='all, delete-orphan')
    # Permanent deletion uses services.deletion to cover logs, indirect links
    # and committed file cleanup; ORM cascades alone cannot remove media safely.

    __table_args__ = (
        db.UniqueConstraint('user_id', 'vin', name='uq_vehicle_user_vin'),
    )

    def __repr__(self):
        return f'<Vehicle {self.name} ({self.make} {self.model})>'
    
    @property
    def full_name(self):
        """Return full vehicle name."""
        parts = [str(self.year) if self.year else '', self.make or '', self.model or '']
        return ' '.join(filter(None, parts)) or self.name

    @property
    def purchase_price_currency(self):
        """The currency the purchase price is in: the one stored with it, otherwise the owner's."""
        return self.purchase_currency or self.owner.chosen_currency
    
    def update_mileage(self, new_mileage):
        """Update mileage if greater than current."""
        if new_mileage and new_mileage > (self.current_mileage or 0):
            self.current_mileage = new_mileage

    def _signed_photo_url(self):
        """Return a signed URL for the vehicle photo."""
        if not self.photo:
            return None
        from app.utils import sign_upload_url
        return sign_upload_url(self.photo)

    def to_header_dict(self):
        """Fields shared by vehicle headers and full records, with no relationship reads."""
        return {
            'id': self.id,
            'revision': self.revision,
            'name': self.name,
            'full_name': self.full_name,
            'make': self.make,
            'model': self.model,
            'year': self.year,
            'license_plate': self.license_plate,
            'current_mileage': self.current_mileage,
            'fuel_type': self.fuel_type,
            'distance_unit': self.distance_unit,
            'archived': self.archived,
            'archived_at': isoformat_utc(self.archived_at),
        }

    def to_dict(self, include_stats=False):
        """Convert to dictionary."""
        from app.services.vehicle_photos import signed_thumbnails
        photo_url = self._signed_photo_url()
        data = {
            **self.to_header_dict(),
            'vin': self.vin,
            'tank_capacity': float(self.tank_capacity) if self.tank_capacity else None,
            'engine_cc': self.engine_cc,
            'transmission': self.transmission,
            'drivetrain': self.drivetrain,
            'color': self.color,
            # Financial (F23) — captured at create, now round-trips for Edit.
            'purchase_currency': self.purchase_currency,
            'purchase_date': self.purchase_date.isoformat() if self.purchase_date else None,
            'purchase_price': float(self.purchase_price) if self.purchase_price is not None else None,
            # Dimensions (F17) — captured on Add/Edit, now exposed for display.
            'vehicle_weight_kg': self.vehicle_weight_kg,
            'vehicle_height_cm': self.vehicle_height_cm,
            'vehicle_length_cm': self.vehicle_length_cm,
            'vehicle_width_cm': self.vehicle_width_cm,
            # Zero is a budget; only an unset one is null (FIX-068).
            'monthly_budget': float(self.monthly_budget) if self.monthly_budget is not None else None,
            'photo': photo_url,
            'photo_url': photo_url,
            'photo_thumbnails': signed_thumbnails(self.photo),
            # F30 — cached health for the garage chip (null until first Health view).
            'health_score': self.health_score,
            'health_computed_at': isoformat_utc(self.health_computed_at) if self.health_computed_at else None,
            'maintenance_intervals': self.maintenance_intervals,
            'display_order': self.display_order or 0,
            'created_at': isoformat_utc(self.created_at) if self.created_at else None,
        }
        
        if include_stats:
            data['stats'] = {
                'avg_fuel_efficiency': self.avg_fuel_efficiency,
                'cost_per_km': self.cost_per_km,
                'maintenance_score': self.maintenance_score,
                'fuel_entries_count': self.fuel_entries.count(),
                'service_entries_count': self.service_entries.count(),
                'active_reminders_count': self.reminders.filter_by(completed=False).count(),
            }
        
        return data
