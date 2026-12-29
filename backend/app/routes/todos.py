"""
GearCargo - Todo Routes
"""

from app.services.vehicle_archive import active_vehicle_condition
from app.services.mutations import mutation_endpoint, commit_mutation
from app.services.task_options import apply_task_options, successor_options

from datetime import datetime
from flask import Blueprint, request, jsonify

from app import db
from app.models import DueDismissal, InspectionResult, Vehicle
from app.models.appointment import WORKSHOP_VERSION
from app.models.todo import Todo
from app.routes.auth import token_required

todos_bp = Blueprint('todos', __name__)


@todos_bp.route('', methods=['GET'])
@token_required
def get_todos(current_user):
    """Get todos."""
    vehicle_id = request.args.get('vehicle_id', type=int)
    status = request.args.get('status')  # pending, completed, all
    page = request.args.get('page', 1, type=int)
    per_page = max(1, min(request.args.get('per_page', 20, type=int), 100))
    
    query = Todo.query.filter_by(user_id=current_user.id)
    if status in ('pending',):
        query = query.filter(active_vehicle_condition(Todo))
    
    if vehicle_id:
        query = query.filter(Todo.vehicle_id == vehicle_id)
    
    if status:
        if status == 'pending':
            query = query.filter(Todo.completed == False)
        elif status == 'completed':
            query = query.filter(Todo.completed == True)
    
    todos = query.order_by(Todo.due_date.asc().nullslast(), Todo.created_at.desc()).paginate(
        page=page, per_page=per_page, error_out=False
    )
    
    return jsonify({
        'todos': [t.to_dict() for t in todos.items],
        'total': todos.total,
        'pages': todos.pages,
        'current_page': page,
    })


@todos_bp.route('', methods=['POST'])
@token_required
@mutation_endpoint(Todo)
def create_todo(current_user):
    """Create a new todo."""
    data = request.get_json()
    
    # Validate vehicle if provided
    vehicle_id = data.get('vehicle_id')
    if vehicle_id:
        vehicle = Vehicle.query.filter_by(
            id=vehicle_id,
            user_id=current_user.id
        ).first()
        if not vehicle:
            return jsonify({'error': 'Vehicle not found'}), 404
    
    if not data.get('title'):
        return jsonify({'error': 'Title is required'}), 400
    
    # Parse due date
    due_date = None
    if data.get('due_date'):
        try:
            due_date = datetime.fromisoformat(data['due_date'].replace('Z', '+00:00')).date()
        except (ValueError, AttributeError):
            pass
    
    # F15: optional recurrence (parity with reminders).
    recurring = bool(data.get('recurring'))
    frequency = data.get('frequency') if recurring else None
    try:
        frequency_value = int(data.get('frequency_value') or 1)
    except (TypeError, ValueError):
        frequency_value = 1
    frequency_value = max(1, frequency_value)

    todo = Todo(
        user_id=current_user.id,
        vehicle_id=vehicle_id,
        title=data['title'],
        description=data.get('description'),
        due_date=due_date,
        priority=data.get('priority', 'medium'),
        recurring=recurring,
        frequency=frequency,
        frequency_value=frequency_value,
        completed=False,
    )
    
    apply_task_options(todo, data, current_user)
    db.session.add(todo)
    commit_mutation()
    
    return jsonify({
        'message': 'Todo created',
        'todo': todo.to_dict()
    }), 201


@todos_bp.route('/<int:todo_id>', methods=['GET'])
@token_required
def get_todo(current_user, todo_id):
    """Get a specific todo."""
    todo = Todo.query.filter_by(
        id=todo_id,
        user_id=current_user.id
    ).first()
    
    if not todo:
        return jsonify({'error': 'Todo not found'}), 404
    
    data = todo.to_dict()
    data['attachments'] = [document.to_dict() for document in todo.documents]
    if todo.vehicle_id is not None:
        data['workshop_version'] = WORKSHOP_VERSION
    return jsonify(data)


@todos_bp.route('/<int:todo_id>', methods=['PUT'])
@token_required
@mutation_endpoint(Todo, 'todo_id')
def update_todo(current_user, todo_id):
    """Update a todo."""
    todo = Todo.query.filter_by(
        id=todo_id,
        user_id=current_user.id
    ).first()
    
    if not todo:
        return jsonify({'error': 'Todo not found'}), 404
    
    data = request.get_json()
    
    if 'title' in data:
        todo.title = data['title']
    if 'description' in data:
        todo.description = data['description']
    if 'due_date' in data:
        previous_date = todo.due_date
        if data['due_date']:
            try:
                todo.due_date = datetime.fromisoformat(data['due_date'].replace('Z', '+00:00')).date()
            except (ValueError, AttributeError):
                pass
        else:
            todo.due_date = None
        if previous_date != todo.due_date:
            todo.notification_state = None
    apply_task_options(todo, data, current_user)
    if 'priority' in data:
        todo.priority = data['priority']
    if 'recurring' in data:
        todo.recurring = bool(data['recurring'])
        if not todo.recurring:
            todo.frequency = None
    if 'frequency' in data:
        todo.frequency = data['frequency'] or None
    if 'frequency_value' in data:
        try:
            todo.frequency_value = max(1, int(data['frequency_value'] or 1))
        except (TypeError, ValueError):
            todo.frequency_value = 1
    if 'completed' in data:
        if data['completed']:
            todo.mark_complete()
        else:
            todo.mark_incomplete()
    
    commit_mutation()
    
    return jsonify({
        'message': 'Todo updated',
        'todo': todo.to_dict()
    })


@todos_bp.route('/<int:todo_id>', methods=['DELETE'])
@token_required
@mutation_endpoint(Todo, 'todo_id')
def delete_todo(current_user, todo_id):
    """Delete a todo."""
    todo = Todo.query.filter_by(
        id=todo_id,
        user_id=current_user.id
    ).first()
    
    if not todo:
        return jsonify({'error': 'Todo not found'}), 404
    
    # Keep the original finding and link timestamp, even on SQLite where
    # foreign key actions can be disabled. Never link a later reused ID.
    InspectionResult.query.filter_by(user_id=current_user.id, todo_id=todo.id).update({
        InspectionResult.todo_id: None, InspectionResult.revision: InspectionResult.revision + 1,
        InspectionResult.updated_at: InspectionResult.updated_at,
    }, synchronize_session='fetch')
    DueDismissal.query.filter_by(user_id=current_user.id, kind='todo', ref_id=todo.id).delete(
        synchronize_session=False)
    from app.routes.attachments import documents_deletion_requested, remove_attachments
    if documents_deletion_requested():
        remove_attachments(todo.documents)
    db.session.delete(todo)
    commit_mutation()
    
    return jsonify({'message': 'Todo deleted'})


@todos_bp.route('/<int:todo_id>/complete', methods=['POST'])
@token_required
@mutation_endpoint(Todo, 'todo_id')
def complete_todo(current_user, todo_id):
    """Mark a todo as complete."""
    todo = Todo.query.filter_by(
        id=todo_id,
        user_id=current_user.id
    ).first()
    
    if not todo:
        return jsonify({'error': 'Todo not found'}), 404
    
    if not todo.completed and todo.recurring and todo.vehicle and todo.vehicle.archived:
        return jsonify({'error': 'Restore the vehicle before completing a recurring task.', 'code': 'VEHICLE_ARCHIVED'}), 409

    if todo.completed:
        result = {'message': 'Todo completed', 'todo': todo.to_dict()}
        successor = Todo.query.filter_by(completed_from_id=todo.id).first()
        if successor is not None:
            result['next_todo'] = successor.to_dict()
        return jsonify(result)
    todo.mark_complete()

    # F15: a recurring todo spawns its next occurrence on completion (parity with
    # reminders). Needs a due_date + frequency to advance from; otherwise it just
    # completes terminally. Mirrors reminders.complete_reminder.
    next_todo = None
    if todo.recurring and todo.frequency and todo.due_date and not Todo.query.filter_by(completed_from_id=todo.id).first():
        from dateutil.relativedelta import relativedelta
        freq_value = todo.frequency_value or 1
        steps = {
            'daily': relativedelta(days=freq_value),
            'weekly': relativedelta(weeks=freq_value),
            'monthly': relativedelta(months=freq_value),
            'yearly': relativedelta(years=freq_value),
        }
        step = steps.get(todo.frequency)
        if step:
            next_todo = Todo(
                completed_from_id=todo.id,
                user_id=todo.user_id,
                vehicle_id=todo.vehicle_id,
                title=todo.title,
                description=todo.description,
                due_date=todo.due_date + step,
                priority=todo.priority,
                recurring=True,
                frequency=todo.frequency,
                frequency_value=todo.frequency_value,
                completed=False,
                **successor_options(todo),
            )
            db.session.add(next_todo)

    commit_mutation()

    resp = {'message': 'Todo completed', 'todo': todo.to_dict()}
    if next_todo is not None:
        resp['next_todo'] = next_todo.to_dict()
    return jsonify(resp)


@todos_bp.route('/<int:todo_id>/incomplete', methods=['POST'])
@token_required
@mutation_endpoint(Todo, 'todo_id')
def incomplete_todo(current_user, todo_id):
    """Mark a todo as incomplete."""
    todo = Todo.query.filter_by(
        id=todo_id,
        user_id=current_user.id
    ).first()
    
    if not todo:
        return jsonify({'error': 'Todo not found'}), 404
    
    todo.mark_incomplete()
    commit_mutation()
    
    return jsonify({
        'message': 'Todo marked incomplete',
        'todo': todo.to_dict()
    })
