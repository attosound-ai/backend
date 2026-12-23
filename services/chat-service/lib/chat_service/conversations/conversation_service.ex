defmodule ChatService.Conversations.ConversationService do
  @moduledoc """
  Business logic for conversations.

  Manages the denormalized conversations table which provides each user
  with a fast-loading list of their conversations, ordered by most recent activity.
  """

  alias ChatService.Conversations.Conversation
  alias ChatService.Repo

  require Logger

  @doc """
  List all conversations for a given user, ordered by most recent activity.
  """
  def list_conversations(user_id) do
    query = """
    SELECT user_id, conversation_id, participant_id, participant_name,
           last_message, last_message_at, unread_count, updated_at, hidden, cleared_at
    FROM conversations
    WHERE user_id = ?
    ORDER BY updated_at DESC
    """

    params = %{"user_id" => {"text", user_id}}

    case Repo.execute_prepared(query, params) do
      {:ok, result} ->
        # A chat this user deleted keeps its row, so the other side can still
        # reach them, but it is gone from the list until a new message lands.
        conversations =
          result
          |> Enum.to_list()
          |> Enum.reject(fn row -> row["hidden"] == true end)
          # The other side is in its 30 day deletion grace: the chat leaves
          # the list until it recovers (nothing is deleted).
          |> ChatService.Accounts.Deactivated.reject_hidden_participants()
          |> Enum.map(&Conversation.from_row/1)

        {:ok, conversations}

      {:error, reason} ->
        Logger.error("Failed to list conversations: #{inspect(reason)}")
        {:error, :query_failed}
    end
  end

  @doc """
  Get or create a conversation between two users.
  Returns the conversation_id.
  """
  def get_or_create_conversation(user_id, participant_id, participant_name \\ nil) do
    query = """
    SELECT conversation_id, participant_id, updated_at FROM conversations
    WHERE user_id = ?
    """

    params = %{"user_id" => {"text", user_id}}

    case Repo.execute_prepared(query, params) do
      {:ok, result} ->
        existing =
          result
          |> Enum.to_list()
          |> Enum.find(fn row ->
            to_string(row["participant_id"]) == participant_id
          end)

        if existing do
          {:ok, to_string(existing["conversation_id"])}
        else
          create_conversation(user_id, participant_id, participant_name)
        end

      {:error, _reason} ->
        create_conversation(user_id, participant_id, participant_name)
    end
  end

  @doc """
  Update the last_message and updated_at for both participants in a conversation.
  Also increments unread_count for the recipient.
  """
  def update_last_message(conversation_id, sender_id, content, timestamp) do
    find_query = """
    SELECT user_id, conversation_id, participant_id, participant_name, unread_count, updated_at
    FROM conversations
    WHERE user_id = ?
    ALLOW FILTERING
    """

    update_conversation_for_participants(
      conversation_id,
      sender_id,
      content,
      timestamp,
      find_query
    )
  end

  @doc """
  Replace the stored preview of a conversation for both participants, in
  place: `updated_at`, `last_message_at` and `unread_count` are left alone, so
  the conversation keeps its position and its badge.

  `preview_for` receives each participant's user id and returns the text for
  that person's row. `known_user_id` is one of the two participants; the other
  is read from that row. Returns the `{user_id, preview}` pairs it wrote.
  """
  def replace_last_message(conversation_id, known_user_id, preview_for)
      when is_function(preview_for, 1) do
    known = to_string(known_user_id)

    case conversation_row(known, conversation_id) do
      nil ->
        []

      row ->
        other = to_string(row["participant_id"])

        [{known, row}, {other, conversation_row(other, conversation_id)}]
        |> Enum.uniq_by(fn {user_id, _row} -> user_id end)
        |> Enum.flat_map(fn
          {_user_id, nil} ->
            []

          {user_id, participant_row} ->
            preview = preview_for.(user_id)

            case write_last_message(
                   user_id,
                   participant_row["updated_at"],
                   conversation_id,
                   preview
                 ) do
              :ok -> [{user_id, preview}]
              :error -> []
            end
        end)
    end
  end

  defp conversation_row(user_id, conversation_id) do
    query = """
    SELECT user_id, conversation_id, participant_id, updated_at
    FROM conversations
    WHERE user_id = ?
    """

    case Repo.execute_prepared(query, %{"user_id" => {"text", user_id}}) do
      {:ok, result} ->
        result
        |> Enum.to_list()
        |> Enum.find(fn row -> to_string(row["conversation_id"]) == conversation_id end)

      {:error, reason} ->
        Logger.error("Conversation row lookup failed: #{inspect(reason)}")
        nil
    end
  end

  defp write_last_message(user_id, updated_at, conversation_id, preview) do
    query = """
    UPDATE conversations
    SET last_message = ?
    WHERE user_id = ? AND updated_at = ? AND conversation_id = ?
    IF EXISTS
    """

    # IF EXISTS on purpose. An UPDATE in Cassandra creates the row when it is
    # not there, and `updated_at` is part of the key: a message arriving
    # between the read and this write moves the conversation to a new row, and
    # a plain UPDATE would leave a second, half empty conversation in the list.
    params = %{
      "last_message" => {"text", preview},
      "user_id" => {"text", user_id},
      "updated_at" => {"timestamp", updated_at},
      "conversation_id" => {"uuid", conversation_id}
    }

    case Repo.execute_prepared(query, params) do
      {:ok, _} ->
        :ok

      {:error, reason} ->
        Logger.error("Conversation preview write failed: #{inspect(reason)}")
        :error
    end
  end

  @doc """
  Reset unread count for a user's conversation.
  Since we need to delete and re-insert (Cassandra clustering key includes updated_at),
  we find the existing row first.
  """
  def reset_unread_count(user_id, conversation_id) do
    find_query = """
    SELECT user_id, conversation_id, participant_id, participant_name,
           last_message, last_message_at, unread_count, updated_at, hidden, cleared_at
    FROM conversations
    WHERE user_id = ?
    """

    params = %{"user_id" => {"text", user_id}}

    case Repo.execute_prepared(find_query, params) do
      {:ok, result} ->
        result
        |> Enum.to_list()
        |> Enum.find(fn row -> to_string(row["conversation_id"]) == conversation_id end)
        |> case do
          nil ->
            :ok

          row ->
            old_updated_at = row["updated_at"]

            delete_query = """
            DELETE FROM conversations
            WHERE user_id = ? AND updated_at = ? AND conversation_id = ?
            """

            delete_params = %{
              "user_id" => {"text", user_id},
              "updated_at" => {"timestamp", old_updated_at},
              "conversation_id" => {"uuid", conversation_id}
            }

            Repo.execute_prepared(delete_query, delete_params)

            # The row is written from scratch after the delete, so anything it
            # carried has to be named again or it comes back null. Opening a
            # chat also brings it out of hiding, but what was cleared stays
            # cleared.
            insert_query = """
            INSERT INTO conversations (user_id, conversation_id, participant_id, participant_name,
                                       last_message, last_message_at, unread_count, updated_at,
                                       hidden, cleared_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """

            insert_params = %{
              "user_id" => {"text", user_id},
              "conversation_id" => {"uuid", conversation_id},
              "participant_id" => {"text", to_string(row["participant_id"])},
              "participant_name" => {"text", row["participant_name"] || ""},
              "last_message" => {"text", row["last_message"] || ""},
              "last_message_at" => {"timestamp", row["last_message_at"] || old_updated_at},
              "unread_count" => {"int", 0},
              "updated_at" => {"timestamp", old_updated_at},
              "hidden" => {"boolean", false},
              "cleared_at" => {"timestamp", row["cleared_at"]}
            }

            Repo.execute_prepared(insert_query, insert_params)
        end

        :ok

      {:error, reason} ->
        Logger.error("Failed to reset unread count: #{inspect(reason)}")
        {:error, :update_failed}
    end
  end

  @doc """
  Get the total unread message count across all conversations for a user.
  """
  def get_total_unread(user_id) do
    query = """
    SELECT unread_count, hidden FROM conversations
    WHERE user_id = ?
    """

    params = %{"user_id" => {"text", user_id}}

    case Repo.execute_prepared(query, params) do
      {:ok, result} ->
        total =
          result
          |> Enum.to_list()
          |> Enum.reject(fn row -> row["hidden"] == true end)
          |> Enum.reduce(0, fn row, acc -> acc + (row["unread_count"] || 0) end)

        {:ok, total}

      {:error, reason} ->
        Logger.error("Failed to get unread count: #{inspect(reason)}")
        {:error, :query_failed}
    end
  end

  @doc """
  Find a conversation by conversation_id for a specific user.
  """
  def find_conversation(user_id, conversation_id) do
    query = """
    SELECT user_id, conversation_id, participant_id, participant_name,
           last_message, last_message_at, unread_count, updated_at, hidden, cleared_at
    FROM conversations
    WHERE user_id = ?
    """

    params = %{"user_id" => {"text", user_id}}

    case Repo.execute_prepared(query, params) do
      {:ok, result} ->
        result
        |> Enum.to_list()
        |> Enum.find(fn row -> to_string(row["conversation_id"]) == conversation_id end)
        |> case do
          nil -> {:error, :not_found}
          row -> {:ok, Conversation.from_row(row)}
        end

      {:error, reason} ->
        Logger.error("Failed to find conversation: #{inspect(reason)}")
        {:error, :query_failed}
    end
  end

  @doc """
  Delete a chat from this user's list, the way WhatsApp and Telegram delete
  one: for this user only, and only what is already there.

  The row is kept rather than removed. The other side still has to be able to
  reach this user, the conversation has to keep its id so the two views never
  split in two, and the stamp of what was deleted has to live somewhere. So
  the row is marked hidden, which takes it out of the list, and `cleared_at`
  is set to now, which takes every message up to this moment out of the
  thread. A new message brings the chat back carrying only itself.
  """
  def clear_conversation(user_id, conversation_id) do
    case find_conversation(user_id, conversation_id) do
      {:ok, conversation} ->
        now = DateTime.utc_now()

        # updated_at is part of the clustering key, so writing the same value
        # back is an upsert of the same row, with no delete to undo.
        query = """
        INSERT INTO conversations (user_id, conversation_id, participant_id, participant_name,
                                   last_message, last_message_at, unread_count, updated_at,
                                   hidden, cleared_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """

        params = %{
          "user_id" => {"text", to_string(user_id)},
          "conversation_id" => {"uuid", conversation_id},
          "participant_id" => {"text", to_string(conversation.participant_id)},
          "participant_name" => {"text", conversation.participant_name || ""},
          "last_message" => {"text", ""},
          "last_message_at" => {"timestamp", conversation.last_message_at || now},
          "unread_count" => {"int", 0},
          "updated_at" => {"timestamp", conversation.updated_at || now},
          "hidden" => {"boolean", true},
          "cleared_at" => {"timestamp", now}
        }

        case Repo.execute_prepared(query, params) do
          {:ok, _} ->
            {:ok, now}

          {:error, reason} ->
            Logger.error("Failed to clear conversation: #{inspect(reason)}")
            {:error, :update_failed}
        end

      {:error, reason} ->
        {:error, reason}
    end
  end

  # Private functions

  defp create_conversation(user_id, participant_id, participant_name) do
    conversation_id = UUID.uuid4()
    now = DateTime.utc_now()

    insert_query = """
    INSERT INTO conversations (user_id, conversation_id, participant_id, participant_name,
                               last_message, last_message_at, unread_count, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    """

    sender_params = %{
      "user_id" => {"text", user_id},
      "conversation_id" => {"uuid", conversation_id},
      "participant_id" => {"text", participant_id},
      "participant_name" => {"text", participant_name || ""},
      "last_message" => {"text", ""},
      "last_message_at" => {"timestamp", now},
      "unread_count" => {"int", 0},
      "updated_at" => {"timestamp", now}
    }

    recipient_params = %{
      "user_id" => {"text", participant_id},
      "conversation_id" => {"uuid", conversation_id},
      "participant_id" => {"text", user_id},
      "participant_name" => {"text", ""},
      "last_message" => {"text", ""},
      "last_message_at" => {"timestamp", now},
      "unread_count" => {"int", 0},
      "updated_at" => {"timestamp", now}
    }

    with {:ok, _} <- Repo.execute_prepared(insert_query, sender_params),
         {:ok, _} <- Repo.execute_prepared(insert_query, recipient_params) do
      {:ok, conversation_id}
    else
      {:error, reason} ->
        Logger.error("Failed to create conversation: #{inspect(reason)}")
        {:error, :insert_failed}
    end
  end

  defp update_conversation_for_participants(
         conversation_id,
         sender_id,
         content,
         timestamp,
         _find_query
       ) do
    # We need to find all conversation entries referencing this conversation_id
    # for both the sender and recipient, then update them.
    # Since Cassandra's partition key is user_id, we need to know both user IDs.
    # We search the sender's conversations to find the participant_id.

    sender_query = """
    SELECT user_id, conversation_id, participant_id, participant_name, unread_count,
           updated_at, cleared_at
    FROM conversations
    WHERE user_id = ?
    """

    sender_params = %{"user_id" => {"text", sender_id}}

    case Repo.execute_prepared(sender_query, sender_params) do
      {:ok, result} ->
        sender_row =
          result
          |> Enum.to_list()
          |> Enum.find(fn row -> to_string(row["conversation_id"]) == conversation_id end)

        if sender_row do
          participant_id = to_string(sender_row["participant_id"])

          # Update sender's conversation entry (delete old, insert new with updated timestamp)
          update_single_conversation(
            sender_id,
            conversation_id,
            to_string(sender_row["participant_id"]),
            sender_row["participant_name"] || "",
            content,
            timestamp,
            sender_row["updated_at"],
            # Sender's unread stays at current or 0
            0,
            sender_row["cleared_at"]
          )

          # Update recipient's conversation entry
          recipient_query = """
          SELECT user_id, conversation_id, participant_id, participant_name, unread_count,
                 updated_at, cleared_at
          FROM conversations
          WHERE user_id = ?
          """

          recipient_params = %{"user_id" => {"text", participant_id}}

          case Repo.execute_prepared(recipient_query, recipient_params) do
            {:ok, recipient_result} ->
              recipient_row =
                recipient_result
                |> Enum.to_list()
                |> Enum.find(fn row -> to_string(row["conversation_id"]) == conversation_id end)

              if recipient_row do
                current_unread = recipient_row["unread_count"] || 0

                update_single_conversation(
                  participant_id,
                  conversation_id,
                  sender_id,
                  recipient_row["participant_name"] || "",
                  content,
                  timestamp,
                  recipient_row["updated_at"],
                  current_unread + 1,
                  recipient_row["cleared_at"]
                )
              end

            {:error, reason} ->
              Logger.error("Failed to update recipient conversation: #{inspect(reason)}")
          end
        end

        :ok

      {:error, reason} ->
        Logger.error("Failed to update sender conversation: #{inspect(reason)}")
        {:error, :update_failed}
    end
  end

  defp update_single_conversation(
         user_id,
         conversation_id,
         participant_id,
         participant_name,
         content,
         timestamp,
         old_updated_at,
         unread_count,
         cleared_at
       ) do
    # Delete old entry (since updated_at is part of the clustering key)
    if old_updated_at do
      delete_query = """
      DELETE FROM conversations
      WHERE user_id = ? AND updated_at = ? AND conversation_id = ?
      """

      delete_params = %{
        "user_id" => {"text", user_id},
        "updated_at" => {"timestamp", old_updated_at},
        "conversation_id" => {"uuid", conversation_id}
      }

      Repo.execute_prepared(delete_query, delete_params)
    end

    # Insert new entry with updated timestamp
    # A new message brings a deleted chat back, the way it does in WhatsApp,
    # but only with what arrives from here on: `cleared_at` rides along.
    insert_query = """
    INSERT INTO conversations (user_id, conversation_id, participant_id, participant_name,
                               last_message, last_message_at, unread_count, updated_at,
                               hidden, cleared_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    """

    insert_params = %{
      "user_id" => {"text", user_id},
      "conversation_id" => {"uuid", conversation_id},
      "participant_id" => {"text", participant_id},
      "participant_name" => {"text", participant_name},
      "last_message" => {"text", content},
      "last_message_at" => {"timestamp", timestamp},
      "unread_count" => {"int", unread_count},
      "updated_at" => {"timestamp", timestamp},
      "hidden" => {"boolean", false},
      "cleared_at" => {"timestamp", cleared_at}
    }

    Repo.execute_prepared(insert_query, insert_params)
  end

  @doc """
  Delete all conversations and their messages for a user (account deletion).

  Delegates to `ChatService.Conversations.AccountDeletion`, which is robust
  (per-step error capture), idempotent, also cleans up reactions, and emits
  telemetry. Kept for backward compatibility; new callers should use the
  primitive directly to get the structured `{:ok, summary} | {:error, reason,
  partial}` result.
  """
  def delete_all_for_user(user_id) do
    case ChatService.Conversations.AccountDeletion.delete_all_for_user(user_id) do
      {:ok, _summary} -> :ok
      {:error, reason, _partial} -> {:error, reason}
    end
  end
end
