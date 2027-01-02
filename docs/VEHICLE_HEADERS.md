# Vehicle headers

## API contract

Use [`vehicleApi.getHeader(id)`](../frontend/src/services/api.js) for `GET /api/vehicles/{id}?view=header`. The [route](../backend/app/routes/vehicles.py) reads a single vehicle owned by the signed-in account. An archived vehicle remains readable. Missing vehicles and vehicles belonging to another account both return the same 404 as the full request.

The response is a flat object of fifteen fields, the same for active and archived vehicles. Thirteen share a [serializer](../backend/app/models/vehicle.py) (`to_header_dict`) with the full response:

| Purpose | Fields | Meaning |
| --- | --- | --- |
| Identity | `id`, `revision` | Vehicle ID and current record revision |
| Display | `name`, `full_name`, `year`, `make`, `model`, `license_plate` | Friendly name, derived name and the individual parts used by existing screens. The derived name joins the available year, make and model and falls back to the friendly name. |
| Energy | `fuel_type` | Stored fuel type, which decides the fuel or charging forms a page offers |
| Status | `archived`, `archived_at` | Archive flag and UTC timestamp or null |
| Odometer | `current_mileage`, `distance_unit` | Stored reading and unit, including `mi`, `miles`, `km`, null and unrecognized legacy values. No conversion is performed. |

The [route](../backend/app/routes/vehicles.py) adds two capability flags, which the full response carries too:

| Purpose | Fields | Meaning |
| --- | --- | --- |
| Task form | `task_options_version` | Version 1 enables [estimates and due-date reminders](VEHICLE_INSPECTIONS.md#estimates-and-reminders) without another request. |
| Charging | `charging_writes_enabled` | Whether this server accepts charging records now (`CHARGING_WRITES_ENABLED`); false during a mixed-version rollout. |

The header skips statistics, photo signing, thumbnail lookups and the edit-only distance lock. Both `vehicleApi.get(id)` and `vehicleApi.getById(id)` continue to request the full record. A missing `distance_unit_locked` in a header gives no information about whether an edit is allowed.

## Caching and offline use

The [private cache](../frontend/src/swPrivateCache.js) uses the complete request URL within the signed-in session. Keep the query string when caching. A vehicle's `?view=header` and full read occupy separate entries. The worker tries the network first and can reuse a matching cached read during an offline revisit while the session remains valid. Signing out clears both entries.

Open each view online before relying on it offline. A full record cached before the upgrade cannot supply the new header URL. Opening a compact page alone does not cache the full fields required by Edit Vehicle. Other page data, such as expense records, also needs to be cached for the requested filters.

## Single-vehicle field inventory

Of the 19 single-vehicle callers reviewed for P07-B, seven pages and nine record forms now request the header. Three pages retain the full read. The tables include fields used in child components, edit defaults and actions. They exclude values from other requests and route parameters.

### Pages using the compact response

| Pages | Vehicle fields consumed | Purpose |
| --- | --- | --- |
| [Timeline](../frontend/src/pages/vehicles/VehicleTimeline.jsx) | `make`, `model` | Heading loaded alongside the first page. Filters and pagination reuse it. The entry count comes from the timeline. |
| [Expenses](../frontend/src/pages/vehicles/VehicleExpenses.jsx) | `make`, `model`, `year`, `distance_unit` | Heading, year view of the doughnut chart, odometers and due readings. |
| [Documents](../frontend/src/pages/vehicles/VehicleDocuments.jsx) | `name` | Heading on the vehicle search page. |
| [Charts](../frontend/src/pages/vehicles/VehicleCharts.jsx) | `make`, `model` | Heading. Cost analytics supply their own distance unit. |
| [Consumables](../frontend/src/pages/vehicles/VehicleConsumables.jsx) | `name`, `distance_unit` | Heading and distance labels. |
| [Appointments](../frontend/src/pages/vehicles/VehicleAppointments.jsx) | `name`, `archived`, `id` | Heading, read-only state, visit payload and work links. |
| [Tires](../frontend/src/pages/vehicles/VehicleTires.jsx) | `name`, `archived`, `id`, `current_mileage`, `distance_unit` | Heading, read-only state, tire form, purchase link and rotation reminder. |
| [Add fuel](../frontend/src/pages/vehicles/AddVehicleFuel.jsx), [reminder](../frontend/src/pages/vehicles/AddVehicleReminder.jsx), [repair](../frontend/src/pages/vehicles/AddVehicleRepair.jsx) and [service](../frontend/src/pages/vehicles/AddVehicleService.jsx) | `name`, `make`, `model`, `current_mileage`, `distance_unit` | Vehicle card and distance labels. Fuel also uses the current reading for new entries. |
| [Add consumable](../frontend/src/pages/vehicles/AddVehicleConsumable.jsx) | `current_mileage`, `distance_unit` | New-entry odometer and distance label. |
| [Add insurance](../frontend/src/pages/vehicles/AddVehicleInsurance.jsx), [parking](../frontend/src/pages/vehicles/AddVehicleParking.jsx), [tax](../frontend/src/pages/vehicles/AddVehicleTax.jsx) and [to-do](../frontend/src/pages/vehicles/AddVehicleTodo.jsx) | `name`, `make`, `model`, `license_plate` | Vehicle card. |

Fuel volume preferences come from the user. Record edit forms capture the edited record's own revision independently of the vehicle. The header preserves the original unit. Existing display fallbacks still apply, including km for a missing unit on Expenses.

### Pages to keep on the full response

Both [Edit Vehicle](../frontend/src/pages/vehicles/EditVehicle.jsx) and [Vehicle Detail](../frontend/src/pages/vehicles/VehicleDetail.jsx) use `id`, `revision`, `name`, `make`, `model`, `year`, `license_plate`, `current_mileage`, `distance_unit`, `fuel_type`, `tank_capacity`, `vehicle_height_cm`, `vehicle_length_cm`, `vehicle_width_cm` and `vehicle_weight_kg`. Their [photo component](../frontend/src/components/vehicles/VehiclePhoto.jsx) uses `photo_thumbnails`, `photo_url` and `photo` for previews and fallback.

- **Edit Vehicle** also reads `distance_unit_locked`, `vin`, `engine_cc`, `drivetrain`, `purchase_date`, `purchase_price`, `purchase_currency` and `maintenance_intervals`. It [captures the revision](../frontend/src/hooks/useMutationIntent.js) before editing.
- **Vehicle Detail** also reads `archived` and uses the [revision for changes](../frontend/src/utils/mutationProtocol.js). Its totals and recent activity load separately.
- **[Alerts](../frontend/src/pages/vehicles/VehicleAlerts.jsx)** renders `make` and `model`. Its prediction logic also checks `insurance_expiry`, `tax_due_date` and `last_inspection_date`. The current [vehicle serializer](../backend/app/models/vehicle.py) omits those three dates even on a full read. Establish their source before migrating this page. Statistics come from a separate request.

[Add Vehicle](../frontend/src/pages/vehicles/AddVehicle.jsx), the [vehicle list](../frontend/src/pages/vehicles/Vehicles.jsx) and [Health](../frontend/src/pages/vehicles/VehicleHealth.jsx) use create, collection or dedicated health and warranty responses. None requests a single-vehicle header.
