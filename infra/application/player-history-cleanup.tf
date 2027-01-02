# Provision separately from the scheduled function. The history worker retains
# its existing permissions and cannot delete history data.
locals {
  # This deployment uses the existing app table and GitHub execution role. Their
  # deterministic names keep a targeted IAM plan from pulling in the resources.
  history_cleanup_table_arn   = "arn:${data.aws_partition.current.partition}:dynamodb:${var.region}:${data.aws_caller_identity.current.account_id}:table/${local.name_prefix}-app"
  history_cleanup_deploy_role = "${local.name_prefix}-github-actions-deploy"
}

resource "aws_iam_role" "player_history_cleanup" {
  count              = var.create_baseline_resources ? 1 : 0
  name               = "${local.name_prefix}-player-history-cleanup"
  assume_role_policy = local.history_lambda_assume
  tags               = local.app_tags
}

resource "aws_iam_role_policy" "player_history_cleanup" {
  count = var.create_baseline_resources ? 1 : 0
  role  = aws_iam_role.player_history_cleanup[0].id
  policy = jsonencode({ Version = "2012-10-17", Statement = [
    {
      Sid      = "QueryHistoryAndRetirement"
      Effect   = "Allow"
      Action   = ["dynamodb:Query"]
      Resource = local.history_cleanup_table_arn
      Condition = {
        "ForAllValues:StringLike" = { "dynamodb:LeadingKeys" = ["PLAYER_HISTORY#*"] }
        Null                      = { "dynamodb:LeadingKeys" = "false" }
      }
    },
    {
      Sid      = "ReadAndCheckRetirementEvidence"
      Effect   = "Allow"
      Action   = ["dynamodb:GetItem", "dynamodb:ConditionCheckItem"]
      Resource = local.history_cleanup_table_arn
      Condition = {
        # A stale staging request can finish after checking the exact retired
        # player's marker. The cleanup role cannot write to that partition.
        "ForAllValues:StringLike" = { "dynamodb:LeadingKeys" = ["PLAYER_HISTORY#*", "LEAGUE#*", "PLAYER_IDENTITY_TOMBSTONE"] }
        Null                      = { "dynamodb:LeadingKeys" = "false" }
      }
    },
    {
      Sid      = "WriteHistoryRetirement"
      Effect   = "Allow"
      Action   = ["dynamodb:PutItem", "dynamodb:DeleteItem"]
      Resource = local.history_cleanup_table_arn
      # DynamoDB IAM limits partition keys. The cleanup code must additionally
      # restrict exact sort keys for temporary rows, retirement and checkpoints.
      Condition = {
        "ForAllValues:StringLike" = { "dynamodb:LeadingKeys" = ["PLAYER_HISTORY#*"] }
        Null                      = { "dynamodb:LeadingKeys" = "false" }
      }
    },
    {
      Sid      = "CleanupLogs"
      Effect   = "Allow"
      Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
      Resource = "arn:${data.aws_partition.current.partition}:logs:${var.region}:${data.aws_caller_identity.current.account_id}:log-group:/aws/lambda/${local.name_prefix}-player-history-cleanup:*"
    }
  ] })
}

resource "aws_iam_role_policy" "player_history_cleanup_deploy" {
  count = var.create_baseline_resources ? 1 : 0
  role  = local.history_cleanup_deploy_role
  policy = jsonencode({ Version = "2012-10-17", Statement = [
    {
      Sid      = "ReadCleanupExecutionRole"
      Effect   = "Allow"
      Action   = ["iam:GetRole"]
      Resource = aws_iam_role.player_history_cleanup[0].arn
    },
    {
      Sid      = "PassCleanupExecutionRole"
      Effect   = "Allow"
      Action   = ["iam:PassRole"]
      Resource = aws_iam_role.player_history_cleanup[0].arn
      Condition = {
        StringEquals = { "iam:PassedToService" = "lambda.amazonaws.com" }
      }
    },
    {
      Sid    = "ManageCleanupSchedule"
      Effect = "Allow"
      Action = [
        "events:DescribeRule", "events:PutRule", "events:DeleteRule",
        "events:PutTargets", "events:RemoveTargets", "events:ListTargetsByRule",
        "events:ListTagsForResource", "events:TagResource", "events:UntagResource"
      ]
      Resource = "arn:${data.aws_partition.current.partition}:events:${var.region}:${data.aws_caller_identity.current.account_id}:rule/${local.name_prefix}-player-history-cleanup"
    }
  ] })
}
