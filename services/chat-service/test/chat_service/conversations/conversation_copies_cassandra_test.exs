defmodule ChatService.Conversations.ConversationCopiesCassandraTest do
  @moduledoc """
  Runs the conversation list against a real Cassandra: the copies of a chat
  that brought deleted chats back in Anthony's list (Dec 31 2026), and the
  race that made them.

  Needs a local Cassandra on 127.0.0.1:9042 and is excluded by default:

      mix test --only cassandra

  It works in its own keyspace, `atto_chat_it`, dropped at the start.
  """

  use ExUnit.Case, async: false

  @moduletag :cassandra
  @moduletag timeout: 300_000

  alias ChatService.Conversations.ConversationService
  alias ChatService.Repo

  @keyspace "atto_chat_it"

  setup_all do
    {:ok, conn} = Xandra.start_link(nodes: ["127.0.0.1:9042"])

    Enum.each(
      [
        "DROP KEYSPACE IF EXISTS #{@keyspace}",
        "CREATE KEYSPACE #{@keyspace} WITH replication = {'class': 'SimpleStrategy', 'replication_factor': 1}",
        # Same table as production (application.ex plus the two ALTERs).
        """
        CREATE TABLE #{@keyspace}.conversations (
          user_id text,
          conversation_id uuid,
          participant_id text,
          participant_name text,
          last_message text,
          last_message_at timestamp,
          unread_count int,
          updated_at timestamp,
          hidden boolean,
          cleared_at timestamp,
          PRIMARY KEY (user_id, updated_at, conversation_id)
        ) WITH CLUSTERING ORDER BY (updated_at DESC, conversation_id ASC)
        """
      ],
      fn cql -> {:ok, _} = Xandra.execute(conn, cql, [], timeout: 60_000) end
    )

    Xandra.stop(conn)

    {:ok, _} =
      Xandra.Cluster.start_link(
        name: ChatService.Repo,
        nodes: ["127.0.0.1:9042"],
        pool_size: 10,
        keyspace: @keyspace
      )

    wait_for_cluster(50)
    :ok
  end

  defp wait_for_cluster(0), do: flunk("Cassandra cluster never connected")

  defp wait_for_cluster(n) do
    case Repo.execute_simple("SELECT now() FROM system.local") do
      {:ok, _} ->
        :ok

      _ ->
        Process.sleep(200)
        wait_for_cluster(n - 1)
    end
  end

  defp uid, do: "it-#{System.unique_integer([:positive])}"

  defp rows(user_id, conversation_id) do
    {:ok, page} =
      Repo.execute_prepared(
        "SELECT conversation_id, updated_at, hidden, unread_count, cleared_at, participant_id FROM conversations WHERE user_id = ?",
        %{"user_id" => {"text", user_id}}
      )

    page |> Enum.to_list() |> Enum.filter(&(to_string(&1["conversation_id"]) == conversation_id))
  end

  defp insert_row(user_id, conversation_id, participant_id, iso, hidden, cleared_iso \\ nil) do
    {:ok, at, 0} = DateTime.from_iso8601(iso)

    cleared =
      case cleared_iso do
        nil -> nil
        c -> c |> DateTime.from_iso8601() |> elem(1)
      end

    {:ok, _} =
      Repo.execute_prepared(
        """
        INSERT INTO conversations (user_id, conversation_id, participant_id, participant_name,
                                   last_message, last_message_at, unread_count, updated_at,
                                   hidden, cleared_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        %{
          "user_id" => {"text", user_id},
          "conversation_id" => {"uuid", conversation_id},
          "participant_id" => {"text", participant_id},
          "participant_name" => {"text", ""},
          "last_message" => {"text", "hola"},
          "last_message_at" => {"timestamp", at},
          "unread_count" => {"int", 1},
          "updated_at" => {"timestamp", at},
          "hidden" => {"boolean", hidden},
          "cleared_at" => {"timestamp", cleared}
        }
      )
  end

  defp listed?(user_id, conversation_id) do
    {:ok, list} = ConversationService.list_conversations(user_id)
    Enum.any?(list, &(to_string(&1.conversation_id) == conversation_id))
  end

  # The reset as it was before this fix: read, delete the key, write it back.
  # Only here to prove the race test below can see the bug.
  defp legacy_reset(user_id, conversation_id) do
    {:ok, page} =
      Repo.execute_prepared(
        "SELECT user_id, conversation_id, participant_id, participant_name, last_message, last_message_at, unread_count, updated_at, hidden, cleared_at FROM conversations WHERE user_id = ?",
        %{"user_id" => {"text", user_id}}
      )

    case Enum.find(Enum.to_list(page), &(to_string(&1["conversation_id"]) == conversation_id)) do
      nil ->
        :ok

      row ->
        Repo.execute_prepared(
          "DELETE FROM conversations WHERE user_id = ? AND updated_at = ? AND conversation_id = ?",
          %{
            "user_id" => {"text", user_id},
            "updated_at" => {"timestamp", row["updated_at"]},
            "conversation_id" => {"uuid", conversation_id}
          }
        )

        Repo.execute_prepared(
          """
          INSERT INTO conversations (user_id, conversation_id, participant_id, participant_name,
                                     last_message, last_message_at, unread_count, updated_at,
                                     hidden, cleared_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          """,
          %{
            "user_id" => {"text", user_id},
            "conversation_id" => {"uuid", conversation_id},
            "participant_id" => {"text", to_string(row["participant_id"])},
            "participant_name" => {"text", row["participant_name"] || ""},
            "last_message" => {"text", row["last_message"] || ""},
            "last_message_at" => {"timestamp", row["last_message_at"]},
            "unread_count" => {"int", 0},
            "updated_at" => {"timestamp", row["updated_at"]},
            "hidden" => {"boolean", false},
            "cleared_at" => {"timestamp", row["cleared_at"]}
          }
        )
    end
  end

  # Messages go one after another (as one person types) while the reader
  # marks the chat read as fast as it can. Returns how many rows the
  # reader's partition holds for that chat after each message.
  defp race(reset_fun, messages) do
    sender = uid()
    reader = uid()
    {:ok, chat} = ConversationService.get_or_create_conversation(sender, reader)

    stop = :atomics.new(1, [])

    readers =
      for _ <- 1..4 do
        Task.async(fn ->
          Stream.repeatedly(fn -> reset_fun.(reader, chat) end)
          |> Stream.take_while(fn _ -> :atomics.get(stop, 1) == 0 end)
          |> Stream.run()
        end)
      end

    counts =
      for i <- 1..messages do
        :ok =
          ConversationService.update_last_message(chat, sender, "m#{i}", DateTime.utc_now())

        Process.sleep(3)
        found = rows(reader, chat)

        if length(found) > 1 and System.get_env("IT_DEBUG") do
          IO.inspect(found, label: "copies after message #{i}")
        end

        length(found)
      end

    :atomics.put(stop, 1, 1)
    Enum.each(readers, &Task.await(&1, 60_000))

    {chat, reader, counts, length(rows(reader, chat))}
  end

  test "a conditional write that finds no row reports applied false" do
    {:ok, page} =
      Repo.execute_prepared(
        "UPDATE conversations SET hidden = ? WHERE user_id = ? AND updated_at = ? AND conversation_id = ? IF EXISTS",
        %{
          "hidden" => {"boolean", true},
          "user_id" => {"text", uid()},
          "updated_at" => {"timestamp", DateTime.utc_now()},
          "conversation_id" => {"uuid", UUID.uuid4()}
        }
      )

    assert [%{"[applied]" => false} | _] = Enum.to_list(page)
  end

  test "the old reset races new messages into copies (control)" do
    {_chat, _reader, counts, final} = race(&legacy_reset/2, 150)
    IO.puts("\n  old reset: most rows for one chat #{Enum.max(counts)}, at the end #{final}")
    assert Enum.max([final | counts]) > 1
  end

  test "marking read never makes a copy, however it races new messages" do
    {chat, reader, counts, final} =
      race(
        &ConversationService.reset_unread_count/2,
        String.to_integer(System.get_env("IT_MSGS") || "150")
      )

    IO.puts("\n  new reset: most rows for one chat #{Enum.max(counts)}, at the end #{final}")
    assert Enum.max([final | counts]) == 1
    assert listed?(reader, chat)
  end

  test "deleting a chat with older copies keeps it out of the list (Anthony, Dec 31)" do
    user = uid()
    chat = UUID.uuid4()
    insert_row(user, chat, "311", "2026-12-22T17:44:17.903Z", false)
    insert_row(user, chat, "311", "2026-12-13T05:19:43.849Z", false, "2026-11-30T14:53:23.975Z")
    insert_row(user, chat, "311", "2026-12-05T22:29:31.203Z", false, "2026-11-30T14:53:23.975Z")

    assert listed?(user, chat)
    assert {:ok, _} = ConversationService.clear_conversation(user, chat)

    refute listed?(user, chat)
    assert [%{"hidden" => true}] = rows(user, chat)
  end

  test "a chat deleted before the fix, with visible copies, is already out of the list" do
    user = uid()
    chat = UUID.uuid4()
    insert_row(user, chat, "282", "2026-12-11T04:06:33.809Z", true, "2026-12-31T21:10:59.865Z")
    insert_row(user, chat, "282", "2026-11-26T13:21:54.222Z", false, "2026-10-14T01:06:16.906Z")

    refute listed?(user, chat)
    assert {:ok, 0} = ConversationService.get_total_unread(user)
  end

  test "unread total counts each chat once" do
    user = uid()
    chat = UUID.uuid4()
    insert_row(user, chat, "308", "2026-11-28T02:51:13.890Z", false)
    insert_row(user, chat, "308", "2026-11-07T01:21:38.898Z", false)
    insert_row(user, chat, "308", "2026-11-06T23:36:38.298Z", false)

    assert {:ok, 1} = ConversationService.get_total_unread(user)
  end

  test "a new message after a delete brings the chat back once, history still cleared" do
    sender = uid()
    reader = uid()
    {:ok, chat} = ConversationService.get_or_create_conversation(sender, reader)
    :ok = ConversationService.update_last_message(chat, sender, "antes", DateTime.utc_now())

    {:ok, cleared_at} = ConversationService.clear_conversation(reader, chat)
    refute listed?(reader, chat)

    Process.sleep(5)
    :ok = ConversationService.update_last_message(chat, sender, "después", DateTime.utc_now())

    assert listed?(reader, chat)
    assert [row] = rows(reader, chat)
    assert row["hidden"] == false
    assert DateTime.compare(row["cleared_at"], DateTime.truncate(cleared_at, :millisecond)) == :eq
  end

  test "opening a chat clears its unread count in place and removes older copies" do
    user = uid()
    chat = UUID.uuid4()
    insert_row(user, chat, "238", "2026-11-18T16:43:44.652Z", false)
    insert_row(user, chat, "238", "2026-10-18T16:57:07.162Z", false)

    :ok = ConversationService.reset_unread_count(user, chat)

    assert [row] = rows(user, chat)
    assert row["unread_count"] == 0
    assert row["participant_id"] == "238"
    assert DateTime.to_iso8601(row["updated_at"]) == "2026-11-18T16:43:44.652Z"
  end

  test "a new message removes every older copy" do
    sender = uid()
    reader = uid()
    {:ok, chat} = ConversationService.get_or_create_conversation(sender, reader)
    insert_row(reader, chat, sender, "2026-10-01T00:00:00.000Z", false)
    insert_row(sender, chat, reader, "2026-10-01T00:00:00.000Z", false)

    :ok = ConversationService.update_last_message(chat, sender, "hola", DateTime.utc_now())

    assert [_] = rows(reader, chat)
    assert [_] = rows(sender, chat)
  end

  test "deleting while messages keep arriving leaves one visible row at most per chat" do
    sender = uid()
    reader = uid()
    {:ok, chat} = ConversationService.get_or_create_conversation(sender, reader)

    writer =
      Task.async(fn ->
        for i <- 1..60 do
          ConversationService.update_last_message(chat, sender, "m#{i}", DateTime.utc_now())
          Process.sleep(2)
        end
      end)

    for _ <- 1..30 do
      ConversationService.clear_conversation(reader, chat)
      Process.sleep(3)
    end

    Task.await(writer, 60_000)
    # One last delete after the messages stop: the chat must leave the list.
    assert {:ok, _} = ConversationService.clear_conversation(reader, chat)
    refute listed?(reader, chat)
    assert Enum.all?(rows(reader, chat), &(&1["hidden"] == true))
  end

  test "both sides typing and reading at once: each list shows the chat once" do
    a = uid()
    b = uid()
    {:ok, chat} = ConversationService.get_or_create_conversation(a, b)

    talk = fn me, other ->
      Task.async(fn ->
        for i <- 1..100 do
          t0 = System.monotonic_time(:microsecond)
          ConversationService.update_last_message(chat, me, "#{me} #{i}", DateTime.utc_now())
          took = System.monotonic_time(:microsecond) - t0
          ConversationService.reset_unread_count(other, chat)
          took
        end
      end)
    end

    times = Task.await_many([talk.(a, b), talk.(b, a)], 120_000) |> List.flatten() |> Enum.sort()

    IO.puts(
      "\n  one message, median #{div(Enum.at(times, div(length(times), 2)), 1000)} ms, p95 #{div(Enum.at(times, div(length(times) * 95, 100)), 1000)} ms"
    )

    for user <- [a, b] do
      {:ok, list} = ConversationService.list_conversations(user)
      assert Enum.count(list, &(to_string(&1.conversation_id) == chat)) == 1
    end

    # Two messages at the same instant can still leave a copy behind; the
    # next message removes it.
    :ok = ConversationService.update_last_message(chat, a, "último", DateTime.utc_now())
    assert [_] = rows(a, chat)
    assert [_] = rows(b, chat)
  end
end
