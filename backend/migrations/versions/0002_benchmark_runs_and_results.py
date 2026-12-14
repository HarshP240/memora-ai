"""benchmark runs and results

Revision ID: 0002
Revises: 0001
"""
import sqlalchemy as sa
from alembic import op

revision = '0002'
down_revision = '0001'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table('benchmark_runs',
    sa.Column('id', sa.String(length=32), nullable=False),
    sa.Column('workload', sa.String(length=40), nullable=False),
    sa.Column('status', sa.String(length=16), nullable=False),
    sa.Column('error', sa.Text(), nullable=True),
    sa.Column('seed', sa.BigInteger(), nullable=False),
    sa.Column('repetitions', sa.Integer(), nullable=False),
    sa.Column('warmups', sa.Integer(), nullable=False),
    sa.Column('strategies', sa.JSON(), nullable=False),
    sa.Column('config', sa.JSON(), nullable=False),
    sa.Column('sequence_hash', sa.String(length=64), nullable=True),
    sa.Column('op_counts', sa.JSON(), nullable=True),
    sa.Column('engine_version', sa.String(length=32), nullable=True),
    sa.Column('timer_overhead_ns', sa.Float(), nullable=True),
    sa.Column('created_at', sa.DateTime(timezone=True), nullable=False),
    sa.Column('started_at', sa.DateTime(timezone=True), nullable=True),
    sa.Column('finished_at', sa.DateTime(timezone=True), nullable=True),
    sa.PrimaryKeyConstraint('id')
    )
    op.create_table('benchmark_results',
    sa.Column('id', sa.Integer(), autoincrement=True, nullable=False),
    sa.Column('run_id', sa.String(length=32), nullable=False),
    sa.Column('strategy', sa.String(length=16), nullable=False),
    sa.Column('skipped', sa.Integer(), nullable=False),
    sa.Column('heap_valid', sa.Boolean(), nullable=False),
    sa.Column('deterministic_consistent', sa.Boolean(), nullable=False),
    sa.Column('metrics', sa.JSON(), nullable=False),
    sa.Column('timing', sa.JSON(), nullable=False),
    sa.Column('trend', sa.JSON(), nullable=False),
    sa.ForeignKeyConstraint(['run_id'], ['benchmark_runs.id'], ondelete='CASCADE'),
    sa.PrimaryKeyConstraint('id')
    )
    with op.batch_alter_table('benchmark_results', schema=None) as batch_op:
        batch_op.create_index(batch_op.f('ix_benchmark_results_run_id'), ['run_id'], unique=False)


def downgrade() -> None:
    with op.batch_alter_table('benchmark_results', schema=None) as batch_op:
        batch_op.drop_index(batch_op.f('ix_benchmark_results_run_id'))
    op.drop_table('benchmark_results')
    op.drop_table('benchmark_runs')
